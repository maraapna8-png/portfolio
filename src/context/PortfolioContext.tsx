import React, { createContext, useContext, useState, useEffect, useCallback, useRef, ReactNode } from 'react';
import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  query,
  orderBy,
  writeBatch,
} from 'firebase/firestore';
import {
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  User,
} from 'firebase/auth';
import {
  Project,
  Service,
  Skill,
  GalleryItem,
  TimelineItem,
  ContactSubmission,
  SiteInfo,
  PageTab,
} from '../types';
import {
  initialProjects,
  initialServices,
  initialSkills,
  initialGalleryItems,
  initialTimeline,
  initialSiteInfo,
} from '../data/initialData';
import {
  derivePasscodeWrappingKey,
  generateInquiryKeyPair,
  wrapPrivateKey,
  unwrapPrivateKey,
  encryptVaultState,
  decryptVaultState,
  sealInquiryPayload,
  unsealInquiryPayload,
} from '../utils/inquiryCrypto';
import {
  resolveGalleryMedia,
  extractGoogleDriveId,
  normalizeImageUrl,
  sanitizeExternalUrl,
} from '../utils/mediaUtils';
import {
  db,
  auth,
  googleProvider,
  ADMIN_EMAIL,
  OperationType,
  handleFirestoreError,
  derivePasscodeVerifierHash,
} from '../firebase';

interface AuthResult {
  ok: boolean;
  error?: string;
}

type AdminAuthMode = 'loading' | 'login' | 'claim';
type AdminAuthProvider = 'server' | 'firestore';

interface PortfolioContextType {
  activePage: PageTab;
  setActivePage: (page: PageTab) => void;
  siteInfo: SiteInfo;
  updateSiteInfo: (info: Partial<SiteInfo>) => Promise<void>;
  projects: Project[];
  addProject: (project: Omit<Project, 'id'>) => Promise<void>;
  updateProject: (id: string, updated: Partial<Project>) => Promise<void>;
  deleteProject: (id: string) => Promise<void>;
  moveProject: (id: string, direction: 'up' | 'down') => Promise<void>;
  reorderProjects: (startIndex: number, endIndex: number) => Promise<void>;
  services: Service[];
  updateService: (id: string, updated: Partial<Service>) => Promise<void>;
  addService: (service: Omit<Service, 'id'>) => Promise<void>;
  deleteService: (id: string) => Promise<void>;
  skills: Skill[];
  updateSkill: (id: string, updated: Partial<Skill>) => Promise<void>;
  addSkill: (skill: Omit<Skill, 'id'>) => Promise<void>;
  deleteSkill: (id: string) => Promise<void>;
  galleryItems: GalleryItem[];
  addGalleryItem: (item: Omit<GalleryItem, 'id'>) => Promise<void>;
  updateGalleryItem: (id: string, updated: Partial<GalleryItem>) => Promise<void>;
  deleteGalleryItem: (id: string) => Promise<void>;
  moveGalleryItem: (id: string, direction: 'up' | 'down' | 'left' | 'right') => Promise<void>;
  reorderGalleryItems: (startIndex: number, endIndex: number) => Promise<void>;
  timelineItems: TimelineItem[];
  addTimelineItem: (item: Omit<TimelineItem, 'id'>) => Promise<void>;
  updateTimelineItem: (id: string, updated: Partial<TimelineItem>) => Promise<void>;
  deleteTimelineItem: (id: string) => Promise<void>;
  contactSubmissions: ContactSubmission[];
  sessionInquiryCount: number;
  submitContact: (submission: Omit<ContactSubmission, 'id' | 'createdAt' | 'read'>) => Promise<void>;
  markContactRead: (id: string, read: boolean) => Promise<void>;
  deleteContactSubmission: (id: string) => Promise<void>;
  clearAllContactSubmissions: () => Promise<void>;
  isAdminAuthenticated: boolean;
  isAuthReady: boolean;
  adminAuthMode: AdminAuthMode;
  isAdminBackendAvailable: boolean | null;
  adminLoginWithPasscode: (passcode: string) => Promise<AuthResult>;
  adminClaimPasscode: (passcode: string) => Promise<AuthResult>;
  resetCloudPasscode: () => Promise<AuthResult>;
  adminLogout: () => Promise<void>;
  isCloudAdminAuthorized: boolean;
  authUser: User | null;
  connectCloudSync: () => Promise<AuthResult>;
  disconnectCloudSync: () => Promise<void>;
  syncLocalToCloud: () => Promise<number>;
  localUnsyncedCount: number;
  isSyncingCloud: boolean;
  selectedProject: Project | null;
  openProjectModal: (project: Project) => void;
  closeProjectModal: () => void;
  selectedGalleryIndex: number | null;
  openGalleryLightbox: (index: number) => void;
  closeGalleryLightbox: () => void;
  isHireMeOpen: boolean;
  openHireMe: () => void;
  closeHireMe: () => void;
  toastMessage: string | null;
  showToast: (msg: string) => void;
  resetAllToDefault: () => Promise<void>;
  showSplash: boolean;
  setShowSplash: (show: boolean) => void;
}

const PortfolioContext = createContext<PortfolioContextType | undefined>(undefined);

// ============================================================================
// PAYLOAD SANITIZATION & BOUNDARY HELPERS (Synced with firebase-blueprint.json)
// ============================================================================
const PROJECT_CATEGORIES: Project['category'][] = ['Websites', 'Business', 'AI', 'Portfolio', 'Other'];
const SKILL_CATEGORIES: Skill['category'][] = ['Frontend', 'Design & UX', 'Content & Video', 'AI & Tools'];
const GALLERY_CATEGORIES: GalleryItem['category'][] = ['My Work', 'Websites', 'Designs', 'Videos', 'Certificates', 'Other'];

const sanitizeId = (id: string | undefined, prefix: string): string => {
  const cleaned = (id || '').replace(/[^a-zA-Z0-9_\-]/g, '').slice(0, 128);
  return cleaned.length > 0 ? cleaned : `${prefix}-${Date.now()}`;
};

const clampStr = (val: unknown, maxLen: number, fallback = ''): string => {
  const s = typeof val === 'string' ? val : fallback;
  return s.slice(0, maxLen);
};

const clampNonEmpty = (val: unknown, maxLen: number, fallback: string): string => {
  const s = clampStr(val, maxLen).trim();
  return s.length > 0 ? s : fallback.slice(0, maxLen);
};

const clampList = (arr: unknown, maxItems = 20, maxItemLen = 200): string[] => {
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().slice(0, maxItemLen))
    .filter((item) => item.length > 0)
    .slice(0, maxItems);
};

const clampOrder = (val: unknown, fallback: number): number => {
  const n = typeof val === 'number' && Number.isFinite(val) ? val : fallback;
  return Math.max(0, Math.min(100000, Math.round(n)));
};

const sanitizeSiteInfoPayload = (info: SiteInfo): Record<string, unknown> => ({
  name: clampNonEmpty(info.name, 120, initialSiteInfo.name),
  title: clampNonEmpty(info.title, 200, initialSiteInfo.title),
  greetingBadge: clampStr(info.greetingBadge, 80, initialSiteInfo.greetingBadge),
  heroIntro: clampStr(info.heroIntro, 1000, initialSiteInfo.heroIntro),
  bio: clampStr(info.bio, 2000, initialSiteInfo.bio),
  experienceYears: clampStr(info.experienceYears, 30, initialSiteInfo.experienceYears),
  websitesCreated: clampStr(info.websitesCreated, 30, initialSiteInfo.websitesCreated),
  projectsCompleted: clampStr(info.projectsCompleted, 30, initialSiteInfo.projectsCompleted),
  happyClients: clampStr(info.happyClients, 30, initialSiteInfo.happyClients),
  email: clampNonEmpty(info.email, 160, initialSiteInfo.email),
  phone: clampStr(info.phone, 50, initialSiteInfo.phone),
  whatsapp: clampStr(info.whatsapp, 50, initialSiteInfo.whatsapp),
  location: clampStr(info.location, 200, initialSiteInfo.location),
  availability: clampStr(info.availability, 200, initialSiteInfo.availability),
  whoIAm: clampStr(info.whoIAm, 3000, initialSiteInfo.whoIAm),
  myGoals: clampStr(info.myGoals, 3000, initialSiteInfo.myGoals),
  updatedAt: new Date().toISOString().slice(0, 64),
});

const sanitizeProjectPayload = (
  p: Project,
  orderIndex: number,
  options: { includeIdAndCreated?: boolean } = { includeIdAndCreated: true }
): Record<string, unknown> => {
  const category = PROJECT_CATEGORIES.includes(p.category) ? p.category : 'Other';
  const payload: Record<string, unknown> = {
    title: clampNonEmpty(p.title, 200, 'Untitled Project'),
    category,
    description: clampStr(p.description, 1000),
    fullDescription: clampStr(p.fullDescription, 5000),
    features: clampList(p.features, 20),
    technologies: clampList(p.technologies, 20),
    imageUrl: clampStr(normalizeImageUrl(p.imageUrl) || p.imageUrl, 2000),
    featured: Boolean(p.featured),
    order: clampOrder(p.order, orderIndex),
    updatedAt: new Date().toISOString().slice(0, 64),
  };

  if (typeof p.liveUrl === 'string') {
    payload.liveUrl = clampStr(sanitizeExternalUrl(p.liveUrl) || p.liveUrl, 2000);
  }
  if (typeof p.githubUrl === 'string') {
    payload.githubUrl = clampStr(sanitizeExternalUrl(p.githubUrl) || p.githubUrl, 2000);
  }
  if (typeof p.challenges === 'string') payload.challenges = clampStr(p.challenges, 3000);
  if (typeof p.solution === 'string') payload.solution = clampStr(p.solution, 3000);
  if (typeof p.completionDate === 'string') payload.completionDate = clampStr(p.completionDate, 40);

  if (options.includeIdAndCreated) {
    payload.id = sanitizeId(p.id, 'proj');
    payload.createdAt = clampStr(p.createdAt || new Date().toISOString(), 64);
  }

  return payload;
};

const sanitizeServicePayload = (
  s: Service,
  orderIndex: number,
  includeId = true
): Record<string, unknown> => {
  const payload: Record<string, unknown> = {
    title: clampNonEmpty(s.title, 150, 'Digital Service'),
    description: clampStr(s.description, 1000),
    iconName: clampNonEmpty(s.iconName, 80, 'Code2'),
    features: clampList(s.features, 20),
    order: clampOrder(s.order, orderIndex),
  };
  if (includeId) payload.id = sanitizeId(s.id, 'srv');
  return payload;
};

const sanitizeSkillPayload = (
  sk: Skill,
  orderIndex: number,
  includeId = true
): Record<string, unknown> => {
  const category = SKILL_CATEGORIES.includes(sk.category) ? sk.category : 'Frontend';
  const level = typeof sk.level === 'number' && Number.isFinite(sk.level)
    ? Math.max(0, Math.min(100, Math.round(sk.level)))
    : 80;
  const payload: Record<string, unknown> = {
    name: clampNonEmpty(sk.name, 100, 'Skill'),
    level,
    category,
    order: clampOrder(sk.order, orderIndex),
  };
  if (typeof sk.iconName === 'string') payload.iconName = clampStr(sk.iconName, 80);
  if (typeof sk.experienceYears === 'string') payload.experienceYears = clampStr(sk.experienceYears, 40);
  if (includeId) payload.id = sanitizeId(sk.id, 'sk');
  return payload;
};

const sanitizeGalleryPayload = (
  g: GalleryItem,
  orderIndex: number,
  options: { includeIdAndCreated?: boolean } = { includeIdAndCreated: true }
): Record<string, unknown> => {
  const category = GALLERY_CATEGORIES.includes(g.category) ? g.category : 'Other';
  const payload: Record<string, unknown> = {
    title: clampNonEmpty(g.title, 200, 'Untitled Media'),
    category,
    imageUrl: clampStr(g.imageUrl, 2000),
    description: clampStr(g.description, 2000),
    order: clampOrder(g.order, orderIndex),
    updatedAt: new Date().toISOString().slice(0, 64),
  };

  if (typeof g.videoUrl === 'string') payload.videoUrl = clampStr(g.videoUrl, 2000);
  if (typeof g.date === 'string') payload.date = clampStr(g.date, 40);
  if (Array.isArray(g.tags)) payload.tags = clampList(g.tags, 20);

  if (options.includeIdAndCreated) {
    payload.id = sanitizeId(g.id, 'gal');
    payload.createdAt = clampStr(g.createdAt || new Date().toISOString(), 64);
  }

  return payload;
};

const sanitizeTimelinePayload = (
  t: TimelineItem,
  orderIndex: number,
  includeId = true
): Record<string, unknown> => {
  const payload: Record<string, unknown> = {
    year: clampNonEmpty(t.year, 50, '2026'),
    title: clampNonEmpty(t.title, 200, 'Milestone'),
    description: clampStr(t.description, 2000),
    achievement: clampStr(t.achievement, 1000),
    order: clampOrder(t.order, orderIndex),
  };
  if (typeof t.imageUrl === 'string') payload.imageUrl = clampStr(t.imageUrl, 2000);
  if (typeof t.badge === 'string') payload.badge = clampStr(t.badge, 80);
  if (includeId) payload.id = sanitizeId(t.id, 'time');
  return payload;
};

const sanitizeContactPayload = (c: ContactSubmission): Record<string, unknown> => {
  const emailRaw = clampNonEmpty(c.email, 160, 'visitor@example.com');
  const email = emailRaw.length >= 3 ? emailRaw : 'visitor@example.com';
  return {
    id: sanitizeId(c.id, 'sub'),
    fullName: clampNonEmpty(c.fullName, 150, 'Visitor'),
    email,
    phone: clampStr(c.phone, 50, 'Not provided'),
    serviceRequired: clampNonEmpty(c.serviceRequired, 150, 'Web Development'),
    projectBudget: clampStr(c.projectBudget, 100, 'Custom'),
    projectDetails: clampStr(c.projectDetails, 2000),
    message: clampNonEmpty(c.message, 5000, 'Inquiry'),
    createdAt: clampNonEmpty(c.createdAt, 64, new Date().toISOString()),
    read: false,
  };
};

// ============================================================================
// LOCALSTORAGE READ HELPERS (Fallback + Local Persistence)
// ============================================================================
const safeSaveLocal = (key: string, value: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore
  }
};

const readLocalSiteInfo = (): SiteInfo => {
  try {
    const saved = localStorage.getItem('portfolio_site_info');
    if (saved) {
      const parsed = JSON.parse(saved);
      if (parsed.websitesCreated === '10+' || parsed.websitesCreated === '12+' || parsed.websitesCreated === '25+' || !parsed.websitesCreated) {
        parsed.websitesCreated = '20+';
      }
      if (parsed.projectsCompleted === '10+' || parsed.projectsCompleted === '25+' || !parsed.projectsCompleted) {
        parsed.projectsCompleted = '20+';
      }
      if (parsed.happyClients === '10+' || parsed.happyClients === '23+' || !parsed.happyClients) {
        parsed.happyClients = '20+';
      }
      if (parsed.email === 'contact@mabdullahazam.dev') {
        parsed.email = ADMIN_EMAIL;
      }
      if (!parsed.phone || parsed.phone.includes('1234567') || parsed.phone.includes('9269700')) {
        parsed.phone = '+92 343 0277466';
      }
      if (!parsed.whatsapp || parsed.whatsapp.includes('1234567') || parsed.whatsapp.includes('9269700')) {
        parsed.whatsapp = '+92 343 0277466';
      }
      if (!parsed.location || parsed.location.includes('Lahore') || parsed.location.includes('Multan')) {
        parsed.location = 'Dera Ismail Khan, Pakistan / Remote Worldwide';
      }
      return { ...initialSiteInfo, ...parsed };
    }
  } catch {
    // ignore
  }
  return initialSiteInfo;
};

const readLocalProjects = (): Project[] => {
  try {
    const saved = localStorage.getItem('portfolio_projects');
    if (saved) {
      const parsed: Project[] = JSON.parse(saved);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.map((p) => {
          const titleLower = (p?.title || '').toLowerCase();
          if (p.id === 'proj-1' || titleLower.includes('sk tea') || p.imageUrl?.includes('1576092768241')) {
            return {
              ...p,
              imageUrl: '/assets/sk_tea_company.jpg',
              liveUrl: p.liveUrl || 'https://sk-tea-company.netlify.app/',
            };
          }
          if (p.id === 'proj-3' || titleLower.includes('nexora') || p.imageUrl?.includes('1618005182384')) {
            return {
              ...p,
              imageUrl: '/assets/nexora_logo.jpg',
              liveUrl: p.liveUrl || 'https://ai-nexoraa.netlify.app/',
            };
          }
          if (p.id === 'proj-4' || titleLower.includes('personal portfolio')) {
            return {
              ...p,
              liveUrl:
                !p.liveUrl || p.liveUrl.includes('abdullah-azam.netlify.app')
                  ? 'https://abdullahdev-com.netlify.app/'
                  : p.liveUrl,
            };
          }
          return p;
        });
      }
    }
  } catch {
    // ignore
  }
  return initialProjects;
};

const readLocalGallery = (): GalleryItem[] => {
  try {
    const saved = localStorage.getItem('portfolio_gallery');
    if (saved) {
      const parsed: GalleryItem[] = JSON.parse(saved);
      if (Array.isArray(parsed) && parsed.length > 0) {
        let list = parsed.map((g) => {
          const titleLower = (g?.title || '').toLowerCase();
          if (g.id === 'gal-2' || titleLower.includes('sk tea') || g.imageUrl?.includes('1576092768241')) {
            return { ...g, imageUrl: '/assets/sk_tea_company.jpg' };
          }
          if (g.id === 'gal-6' || titleLower.includes('nexora') || g.imageUrl?.includes('1618005182384')) {
            return { ...g, imageUrl: '/assets/nexora_logo.jpg' };
          }
          if (g.id === 'gal-4' || titleLower.includes('promo video') || g.imageUrl?.includes('1536240478700')) {
            return {
              ...g,
              imageUrl: '/assets/nexora_promo_thumb.jpg',
              videoUrl: '/assets/nexora_promo.mp4',
              description: '4K Nexora brand promo commercial with holographic UI motion design, sound design, and color grading.',
            };
          }
          if (g.id === 'gal-3' || titleLower.includes('doctor portal')) {
            return {
              ...g,
              title: 'Doctor Portal & Clinic Website',
              category: 'Websites' as const,
              description: 'Healthcare patient portal and clinic website for appointments and telehealth.',
              tags: ['Websites', 'Healthcare', 'Clinic'],
            };
          }
          if (
            titleLower.includes('tea promotional video') ||
            g.imageUrl?.includes('drive.google.com') ||
            g.videoUrl?.includes('drive.google.com') ||
            g.imageUrl?.includes('1c1y3DN') ||
            g.videoUrl?.includes('1c1y3DN')
          ) {
            const driveUrl =
              g.videoUrl && g.videoUrl.includes('drive.google.com')
                ? g.videoUrl
                : g.imageUrl && g.imageUrl.includes('drive.google.com')
                ? g.imageUrl
                : 'https://drive.google.com/file/d/1c1y3DN_7hynbpY09-zZFGP2gORXBXgTB/view?usp=sharing';
            const driveId = extractGoogleDriveId(driveUrl) || '1c1y3DN_7hynbpY09-zZFGP2gORXBXgTB';
            return {
              ...g,
              category: 'Videos' as const,
              videoUrl: driveUrl,
              imageUrl: `https://drive.google.com/thumbnail?id=${driveId}&sz=w1000`,
            };
          }
          return g;
        });

        const hasTeaPromo = list.some(
          (g) =>
            (g?.title || '').toLowerCase().includes('tea promotional video') ||
            g.videoUrl?.includes('1c1y3DN_7hynbpY09') ||
            g.id === 'gal-tea-promo'
        );
        if (!hasTeaPromo) {
          const teaItem = initialGalleryItems.find((g) => g.id === 'gal-tea-promo');
          if (teaItem) list = [teaItem, ...list];
        }
        return list;
      }
    }
  } catch {
    // ignore
  }
  return initialGalleryItems;
};

const readLocalServices = (): Service[] => {
  try {
    const saved = localStorage.getItem('portfolio_services');
    const parsed = saved ? JSON.parse(saved) : null;
    if (Array.isArray(parsed) && parsed.length > 0) return parsed;
  } catch {
    // ignore
  }
  return initialServices;
};

const readLocalSkills = (): Skill[] => {
  try {
    const saved = localStorage.getItem('portfolio_skills');
    const parsed = saved ? JSON.parse(saved) : null;
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed.filter((s: Skill) => s.name !== 'HTML' && s.name !== 'CSS' && s.name !== 'JavaScript');
    }
  } catch {
    // ignore
  }
  return initialSkills;
};

const readLocalTimeline = (): TimelineItem[] => {
  try {
    const saved = localStorage.getItem('portfolio_timeline');
    const parsed = saved ? JSON.parse(saved) : null;
    if (Array.isArray(parsed) && parsed.length > 0) return parsed;
  } catch {
    // ignore
  }
  return initialTimeline;
};

const VALID_PAGES: PageTab[] = ['home', 'about', 'projects', 'gallery', 'history', 'contact', 'admin'];

const resolvePageFromUrl = (): PageTab => {
  if (typeof window === 'undefined') return 'home';
  const hashClean = window.location.hash.replace(/^#\/?/, '').toLowerCase() as PageTab;
  if (VALID_PAGES.includes(hashClean)) return hashClean;
  const pathClean = window.location.pathname.replace(/^\/+|\/+$/g, '').toLowerCase() as PageTab;
  if (VALID_PAGES.includes(pathClean)) return pathClean;
  return 'home';
};

const shouldShowInitialSplash = (): boolean => {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const isAutomatedOrCrawler =
    navigator.webdriver === true ||
    /bot|crawler|spider|googlebot|bingbot|yandex|slurp|duckduckbot|baiduspider|facebookexternalhit|twitterbot|rogerbot|linkedinbot|embedly|quora|pinterest|slackbot|whatsapp|applebot|headlesschrome|lighthouse|pagespeed|chrome-lighthouse|inspectiontool/i.test(
      ua
    );
  if (isAutomatedOrCrawler) return false;
  try {
    if (sessionStorage.getItem('portfolio_splash_seen') === '1') return false;
  } catch {
    // ignore storage errors
  }
  return true;
};

const PAGE_TITLES: Record<PageTab, string> = {
  home: 'Website Developer in Pakistan | M Abdullah Azam',
  about: 'About M Abdullah Azam | Web Developer & Digital Creator',
  projects: 'Projects | M Abdullah Azam - Web Developer',
  gallery: 'Gallery & Media | M Abdullah Azam',
  history: 'Career History & Milestones | M Abdullah Azam',
  contact: 'Contact M Abdullah Azam | Hire a Web Developer',
  admin: 'Admin Dashboard | M Abdullah Azam',
};

export const PortfolioProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [activePage, setActivePageState] = useState<PageTab>(resolvePageFromUrl);

  const setActivePage = useCallback((page: PageTab) => {
    setActivePageState(page);
    if (typeof window !== 'undefined') {
      const targetPath = page === 'home' ? '/' : `/${page}`;
      if (window.location.pathname !== targetPath || window.location.hash) {
        try {
          window.history.pushState({ page }, '', targetPath);
        } catch {
          // ignore history restrictions
        }
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }, []);

  useEffect(() => {
    const handlePopState = () => {
      setActivePageState(resolvePageFromUrl());
    };
    window.addEventListener('popstate', handlePopState);
    window.addEventListener('hashchange', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
      window.removeEventListener('hashchange', handlePopState);
    };
  }, []);

  useEffect(() => {
    document.title = PAGE_TITLES[activePage] || PAGE_TITLES.home;
    const canonical = document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
    if (canonical) {
      canonical.href =
        activePage === 'home'
          ? 'https://abdullahdev-com.netlify.app/'
          : `https://abdullahdev-com.netlify.app/${activePage}`;
    }
  }, [activePage]);

  // Core portfolio states
  const [siteInfo, setSiteInfo] = useState<SiteInfo>(readLocalSiteInfo);
  const [projects, setProjects] = useState<Project[]>(readLocalProjects);
  const [services, setServices] = useState<Service[]>(readLocalServices);
  const [skills, setSkills] = useState<Skill[]>(readLocalSkills);
  const [galleryItems, setGalleryItems] = useState<GalleryItem[]>(readLocalGallery);
  const [timelineItems, setTimelineItems] = useState<TimelineItem[]>(readLocalTimeline);
  const [contactSubmissions, setContactSubmissions] = useState<ContactSubmission[]>([]);

  // Encrypted inquiry vault & sealed inquiry state (in-memory only)
  const [vaultSession, setVaultSession] = useState<{
    verifierHash: string;
    wrappingKey: CryptoKey;
    privateKey: CryptoKey;
  } | null>(null);
  const [vaultReadIds, setVaultReadIds] = useState<Set<string>>(new Set());
  const [vaultDeletedIds, setVaultDeletedIds] = useState<Set<string>>(new Set());
  const [sealedDocs, setSealedDocs] = useState<
    Array<{
      id: string;
      keyId: string;
      wrappedKey: string;
      iv: string;
      ciphertext: string;
      createdAt: string;
    }>
  >([]);
  const [cloudContactSubmissions, setCloudContactSubmissions] = useState<ContactSubmission[]>([]);
  const [pendingSessionSubmissions, setPendingSessionSubmissions] = useState<ContactSubmission[]>([]);
  const decryptedCacheRef = useRef<Map<string, ContactSubmission>>(new Map());

  // Cloud tracking refs & state
  const [isCloudSeeded, setIsCloudSeeded] = useState<boolean>(false);
  const [cloudProjectIds, setCloudProjectIds] = useState<Set<string>>(new Set());
  const [cloudGalleryIds, setCloudGalleryIds] = useState<Set<string>>(new Set());
  const [cloudServiceIds, setCloudServiceIds] = useState<Set<string>>(new Set());
  const [cloudSkillIds, setCloudSkillIds] = useState<Set<string>>(new Set());
  const [cloudTimelineIds, setCloudTimelineIds] = useState<Set<string>>(new Set());
  const [isSyncingCloud, setIsSyncingCloud] = useState<boolean>(false);
  const [localUnsyncedCount, setLocalUnsyncedCount] = useState<number>(0);

  // Admin Passcode Session State (token stored strictly in React memory)
  const [adminToken, setAdminToken] = useState<string | null>(null);
  const [adminAuthMode, setAdminAuthMode] = useState<AdminAuthMode>('loading');
  const [adminAuthProvider, setAdminAuthProvider] = useState<AdminAuthProvider>('server');
  const [isAdminBackendAvailable, setIsAdminBackendAvailable] = useState<boolean | null>(null);
  const [isAuthReady, setIsAuthReady] = useState<boolean>(false);
  const isAdminAuthenticated = Boolean(adminToken);

  // Optional Firebase Cloud Sync Auth State (Google Auth for Firestore write rules)
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [isFirebaseAuthReady, setIsFirebaseAuthReady] = useState<boolean>(false);
  const [sessionInquiryCount, setSessionInquiryCount] = useState<number>(0);
  const isCloudAdminAuthorized = Boolean(
    authUser &&
      authUser.email?.toLowerCase() === ADMIN_EMAIL &&
      authUser.emailVerified
  );

  // Modals & UI state
  const [selectedProject, setSelectedProject] = useState<Project | null>(null);
  const [selectedGalleryIndex, setSelectedGalleryIndex] = useState<number | null>(null);
  const [isHireMeOpen, setIsHireMeOpen] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [showSplash, setShowSplashState] = useState<boolean>(shouldShowInitialSplash);
  const [firestoreAsyncError, setFirestoreAsyncError] = useState<Error | null>(null);

  const setShowSplash = useCallback((show: boolean) => {
    setShowSplashState(show);
    if (!show) {
      try {
        sessionStorage.setItem('portfolio_splash_seen', '1');
      } catch {
        // ignore storage errors
      }
    }
  }, []);

  if (firestoreAsyncError) {
    throw firestoreAsyncError;
  }

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    setTimeout(() => {
      setToastMessage(null);
    }, 3500);
  }, []);

  // Purge legacy insecure localStorage keys
  useEffect(() => {
    try {
      localStorage.removeItem('portfolio_contacts');
      localStorage.removeItem('portfolio_admin_auth');
    } catch {
      // ignore
    }
  }, []);

  // 1. Check Server Admin Auth Mode (/api/admin/status) with Firestore fallback for static hosts
  useEffect(() => {
    if (isAdminAuthenticated) return;
    let active = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);

    const resolveFirestoreAuthMode = async () => {
      try {
        const metaSnap = await getDocFromServer(doc(db, 'adminAuthStatus', 'meta'));
        if (!active) return;
        setAdminAuthProvider('firestore');
        setAdminAuthMode(metaSnap.exists() ? 'login' : 'claim');
      } catch {
        if (!active) return;
        setAdminAuthProvider('firestore');
        setAdminAuthMode('login');
      }
    };

    const checkStatus = async () => {
      try {
        const res = await fetch('/api/admin/status', {
          cache: 'no-store',
          signal: controller.signal,
        });
        const contentType = res.headers.get('content-type') || '';
        if (res.ok && contentType.includes('application/json') && active) {
          const data = (await res.json()) as { mode?: 'login' | 'claim' };
          setIsAdminBackendAvailable(true);
          setAdminAuthProvider('server');
          setAdminAuthMode(data.mode === 'claim' ? 'claim' : 'login');
        } else if (active) {
          setIsAdminBackendAvailable(false);
          await resolveFirestoreAuthMode();
        }
      } catch {
        if (active) {
          setIsAdminBackendAvailable(false);
          await resolveFirestoreAuthMode();
        }
      } finally {
        clearTimeout(timer);
        if (active) setIsAuthReady(true);
      }
    };
    void checkStatus();
    return () => {
      active = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [activePage, isAdminAuthenticated]);

  // 2. Firebase Auth State Listener (for Cloud Sync privilege)
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      setAuthUser(user);
      setIsFirebaseAuthReady(true);
    });
    return () => unsubscribe();
  }, []);

  // 3. Public Real-time Firestore Listeners (Active across all origins & visitors)
  useEffect(() => {
    const unsubSiteInfo = onSnapshot(
      doc(db, 'siteConfig', 'main'),
      (snap) => {
        if (snap.exists()) {
          setIsCloudSeeded(true);
          const data = snap.data() as SiteInfo;
          setSiteInfo(data);
          safeSaveLocal('portfolio_site_info', data);
        } else {
          setIsCloudSeeded(false);
        }
      },
      (error) => {
        console.warn('Firestore public read fallback (siteConfig/main):', error.message);
      }
    );

    const unsubProjects = onSnapshot(
      query(collection(db, 'projects'), orderBy('order', 'asc')),
      (snapshot) => {
        const ids = new Set<string>();
        const docs: Project[] = snapshot.docs.map((d) => {
          ids.add(d.id);
          return d.data() as Project;
        });
        setCloudProjectIds(ids);
        if (docs.length > 0) {
          setProjects(docs);
          safeSaveLocal('portfolio_projects', docs);
        }
      },
      (error) => {
        console.warn('Firestore public read fallback (projects):', error.message);
      }
    );

    const unsubGallery = onSnapshot(
      query(collection(db, 'gallery'), orderBy('order', 'asc')),
      (snapshot) => {
        const ids = new Set<string>();
        const docs: GalleryItem[] = snapshot.docs.map((d) => {
          ids.add(d.id);
          return d.data() as GalleryItem;
        });
        setCloudGalleryIds(ids);
        if (docs.length > 0) {
          setGalleryItems(docs);
          safeSaveLocal('portfolio_gallery', docs);
        }
      },
      (error) => {
        console.warn('Firestore public read fallback (gallery):', error.message);
      }
    );

    const unsubServices = onSnapshot(
      query(collection(db, 'services'), orderBy('order', 'asc')),
      (snapshot) => {
        const ids = new Set<string>();
        const docs: Service[] = snapshot.docs.map((d) => {
          ids.add(d.id);
          return d.data() as Service;
        });
        setCloudServiceIds(ids);
        if (docs.length > 0) {
          setServices(docs);
          safeSaveLocal('portfolio_services', docs);
        }
      },
      (error) => {
        console.warn('Firestore public read fallback (services):', error.message);
      }
    );

    const unsubSkills = onSnapshot(
      query(collection(db, 'skills'), orderBy('order', 'asc')),
      (snapshot) => {
        const ids = new Set<string>();
        const docs: Skill[] = snapshot.docs.map((d) => {
          ids.add(d.id);
          return d.data() as Skill;
        });
        setCloudSkillIds(ids);
        if (docs.length > 0) {
          setSkills(docs);
          safeSaveLocal('portfolio_skills', docs);
        }
      },
      (error) => {
        console.warn('Firestore public read fallback (skills):', error.message);
      }
    );

    const unsubTimeline = onSnapshot(
      query(collection(db, 'timeline'), orderBy('order', 'asc')),
      (snapshot) => {
        const ids = new Set<string>();
        const docs: TimelineItem[] = snapshot.docs.map((d) => {
          ids.add(d.id);
          return d.data() as TimelineItem;
        });
        setCloudTimelineIds(ids);
        if (docs.length > 0) {
          setTimelineItems(docs);
          safeSaveLocal('portfolio_timeline', docs);
        }
      },
      (error) => {
        console.warn('Firestore public read fallback (timeline):', error.message);
      }
    );

    return () => {
      unsubSiteInfo();
      unsubProjects();
      unsubGallery();
      unsubServices();
      unsubSkills();
      unsubTimeline();
    };
  }, []);

  // 4. Passcode-Verified Sealed Inquiries & Legacy Admin Contact Listeners
  useEffect(() => {
    if (!isAdminAuthenticated || !vaultSession) {
      setSealedDocs([]);
      return;
    }

    const unsubVault = onSnapshot(
      doc(db, 'adminKeyVault', vaultSession.verifierHash),
      async (snapshot) => {
        if (!snapshot.exists()) return;
        const data = snapshot.data() as {
          encryptedState?: string;
          stateIv?: string;
        };
        try {
          const decoded = await decryptVaultState(
            data.encryptedState || '',
            data.stateIv || '',
            vaultSession.wrappingKey
          );
          setVaultReadIds(new Set(decoded.readIds));
          setVaultDeletedIds(new Set(decoded.deletedIds));
        } catch {
          // ignore transient decrypt issues
        }
      },
      (error) => {
        try {
          handleFirestoreError(
            error,
            OperationType.GET,
            `adminKeyVault/${vaultSession.verifierHash}`
          );
        } catch (err) {
          setFirestoreAsyncError(err instanceof Error ? err : new Error(String(err)));
        }
      }
    );

    const unsubSealed = onSnapshot(
      collection(db, 'sealedInquiries'),
      (snapshot) => {
        const docs = snapshot.docs.map((d) =>
          d.data() as {
            id: string;
            keyId: string;
            wrappedKey: string;
            iv: string;
            ciphertext: string;
            createdAt: string;
          }
        );
        setSealedDocs(docs);
      },
      (error) => {
        try {
          handleFirestoreError(error, OperationType.LIST, 'sealedInquiries');
        } catch (err) {
          setFirestoreAsyncError(err instanceof Error ? err : new Error(String(err)));
        }
      }
    );

    return () => {
      unsubVault();
      unsubSealed();
    };
  }, [isAdminAuthenticated, vaultSession]);

  useEffect(() => {
    if (!isFirebaseAuthReady || !isCloudAdminAuthorized) {
      setCloudContactSubmissions([]);
      return;
    }

    const unsubContacts = onSnapshot(
      collection(db, 'contactSubmissions'),
      (snapshot) => {
        const docs: ContactSubmission[] = snapshot.docs
          .map((d) => d.data() as ContactSubmission)
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        setCloudContactSubmissions(docs);
      },
      (error) => {
        try {
          handleFirestoreError(error, OperationType.LIST, 'contactSubmissions');
        } catch (err) {
          setFirestoreAsyncError(err instanceof Error ? err : new Error(String(err)));
        }
      }
    );

    return () => unsubContacts();
  }, [isFirebaseAuthReady, isCloudAdminAuthorized]);

  // Decrypt & merge sealed inquiries + legacy/session inquiries when Admin is unlocked
  useEffect(() => {
    if (!isAdminAuthenticated) {
      setContactSubmissions([]);
      return;
    }

    let cancelled = false;
    const resolveInquiries = async () => {
      const mergedMap = new Map<string, ContactSubmission>();

      if (vaultSession?.privateKey) {
        for (const item of sealedDocs) {
          if (vaultDeletedIds.has(item.id)) continue;
          let decoded = decryptedCacheRef.current.get(item.id);
          if (!decoded) {
            const unsealed = await unsealInquiryPayload(item, vaultSession.privateKey);
            if (unsealed) {
              decoded = unsealed;
              decryptedCacheRef.current.set(item.id, unsealed);
            }
          }
          if (decoded) {
            mergedMap.set(item.id, {
              ...decoded,
              read: vaultReadIds.has(item.id),
            });
          }
        }
      }

      for (const c of cloudContactSubmissions) {
        if (vaultDeletedIds.has(c.id)) continue;
        if (!mergedMap.has(c.id)) {
          mergedMap.set(c.id, {
            ...c,
            read: Boolean(c.read || vaultReadIds.has(c.id)),
          });
        }
      }

      for (const c of pendingSessionSubmissions) {
        if (vaultDeletedIds.has(c.id)) continue;
        if (!mergedMap.has(c.id)) {
          mergedMap.set(c.id, {
            ...c,
            read: Boolean(c.read || vaultReadIds.has(c.id)),
          });
        }
      }

      if (cancelled) return;
      const sorted = Array.from(mergedMap.values()).sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
      setContactSubmissions(sorted);
    };

    void resolveInquiries();
    return () => {
      cancelled = true;
    };
  }, [
    isAdminAuthenticated,
    vaultSession,
    sealedDocs,
    vaultReadIds,
    vaultDeletedIds,
    cloudContactSubmissions,
    pendingSessionSubmissions,
  ]);

  // Track unsynced local items compared to Firestore
  useEffect(() => {
    if (!isCloudSeeded) {
      setLocalUnsyncedCount(projects.length > initialProjects.length ? projects.length - initialProjects.length : 0);
      return;
    }
    const unsyncedProjs = projects.filter((p) => !cloudProjectIds.has(sanitizeId(p.id, 'proj')));
    const unsyncedGal = galleryItems.filter((g) => !cloudGalleryIds.has(sanitizeId(g.id, 'gal')));
    setLocalUnsyncedCount(unsyncedProjs.length + unsyncedGal.length);
  }, [isCloudSeeded, projects, galleryItems, cloudProjectIds, cloudGalleryIds]);

  // 5. Cloud Sync / Seeding (Only runs when Firebase Cloud Admin is authorized)
  const migrationAttemptedRef = useRef(false);

  const syncLocalToCloud = useCallback(async (): Promise<number> => {
    if (!isCloudAdminAuthorized) return 0;
    setIsSyncingCloud(true);
    let syncedCount = 0;

    try {
      const [
        siteSnap,
        projSnap,
        galSnap,
        srvSnap,
        skSnap,
        timeSnap,
      ] = await Promise.all([
        getDoc(doc(db, 'siteConfig', 'main')),
        getDocs(collection(db, 'projects')),
        getDocs(collection(db, 'gallery')),
        getDocs(collection(db, 'services')),
        getDocs(collection(db, 'skills')),
        getDocs(collection(db, 'timeline')),
      ]);

      const batch = writeBatch(db);
      const existingProjIds = new Set(projSnap.docs.map((d) => d.id));
      const existingGalIds = new Set(galSnap.docs.map((d) => d.id));
      const existingSrvIds = new Set(srvSnap.docs.map((d) => d.id));
      const existingSkIds = new Set(skSnap.docs.map((d) => d.id));
      const existingTimeIds = new Set(timeSnap.docs.map((d) => d.id));

      if (!siteSnap.exists()) {
        batch.set(doc(db, 'siteConfig', 'main'), sanitizeSiteInfoPayload(siteInfo));
        syncedCount += 1;
      }

      if (existingProjIds.size === 0) {
        projects.forEach((p, idx) => {
          const id = sanitizeId(p.id, 'proj');
          batch.set(doc(db, 'projects', id), sanitizeProjectPayload({ ...p, id }, idx));
          syncedCount += 1;
        });
      } else {
        let nextOrder = existingProjIds.size;
        projects.forEach((p) => {
          const id = sanitizeId(p.id, 'proj');
          if (!existingProjIds.has(id)) {
            batch.set(doc(db, 'projects', id), sanitizeProjectPayload({ ...p, id }, nextOrder++));
            syncedCount += 1;
          }
        });
      }

      if (existingGalIds.size === 0) {
        galleryItems.forEach((g, idx) => {
          const id = sanitizeId(g.id, 'gal');
          batch.set(doc(db, 'gallery', id), sanitizeGalleryPayload({ ...g, id }, idx));
          syncedCount += 1;
        });
      } else {
        let nextOrder = existingGalIds.size;
        galleryItems.forEach((g) => {
          const id = sanitizeId(g.id, 'gal');
          if (!existingGalIds.has(id)) {
            batch.set(doc(db, 'gallery', id), sanitizeGalleryPayload({ ...g, id }, nextOrder++));
            syncedCount += 1;
          }
        });
      }

      if (existingSrvIds.size === 0) {
        services.forEach((s, idx) => {
          const id = sanitizeId(s.id, 'srv');
          batch.set(doc(db, 'services', id), sanitizeServicePayload({ ...s, id }, idx));
          syncedCount += 1;
        });
      }

      if (existingSkIds.size === 0) {
        skills.forEach((sk, idx) => {
          const id = sanitizeId(sk.id, 'sk');
          batch.set(doc(db, 'skills', id), sanitizeSkillPayload({ ...sk, id }, idx));
          syncedCount += 1;
        });
      }

      if (existingTimeIds.size === 0) {
        timelineItems.forEach((t, idx) => {
          const id = sanitizeId(t.id, 'time');
          batch.set(doc(db, 'timeline', id), sanitizeTimelinePayload({ ...t, id }, idx));
          syncedCount += 1;
        });
      }

      if (syncedCount > 0) {
        await batch.commit();
      }
      try {
        localStorage.setItem('portfolio_cloud_migrated_v1', 'true');
      } catch {
        // ignore
      }
      setLocalUnsyncedCount(0);
      return syncedCount;
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'batch-seed-sync');
    } finally {
      setIsSyncingCloud(false);
    }
  }, [isCloudAdminAuthorized, siteInfo, projects, galleryItems, services, skills, timelineItems]);

  useEffect(() => {
    if (!isFirebaseAuthReady || !isCloudAdminAuthorized || migrationAttemptedRef.current) return;
    migrationAttemptedRef.current = true;

    const runInitialCloudSync = async () => {
      const alreadyMigratedOrigin = (() => {
        try {
          return localStorage.getItem('portfolio_cloud_migrated_v1') === 'true';
        } catch {
          return false;
        }
      })();

      try {
        const siteSnap = await getDoc(doc(db, 'siteConfig', 'main'));
        if (!siteSnap.exists() || !alreadyMigratedOrigin) {
          const count = await syncLocalToCloud();
          if (count > 0) {
            showToast(`Synced ${count} portfolio items to shared cloud database`);
          }
        }
      } catch (err) {
        console.error('Auto cloud sync error:', err);
      }
    };

    void runInitialCloudSync();
  }, [isFirebaseAuthReady, isCloudAdminAuthorized, syncLocalToCloud, showToast]);

  const ensureCollectionInCloud = async (
    target: 'projects' | 'gallery' | 'services' | 'skills' | 'timeline'
  ) => {
    if (!isCloudAdminAuthorized) return;
    const batch = writeBatch(db);
    let writes = 0;

    if (target === 'projects') {
      projects.forEach((p, idx) => {
        const id = sanitizeId(p.id, 'proj');
        if (!cloudProjectIds.has(id)) {
          batch.set(doc(db, 'projects', id), sanitizeProjectPayload({ ...p, id }, idx));
          writes++;
        }
      });
    } else if (target === 'gallery') {
      galleryItems.forEach((g, idx) => {
        const id = sanitizeId(g.id, 'gal');
        if (!cloudGalleryIds.has(id)) {
          batch.set(doc(db, 'gallery', id), sanitizeGalleryPayload({ ...g, id }, idx));
          writes++;
        }
      });
    } else if (target === 'services') {
      services.forEach((s, idx) => {
        const id = sanitizeId(s.id, 'srv');
        if (!cloudServiceIds.has(id)) {
          batch.set(doc(db, 'services', id), sanitizeServicePayload({ ...s, id }, idx));
          writes++;
        }
      });
    } else if (target === 'skills') {
      skills.forEach((sk, idx) => {
        const id = sanitizeId(sk.id, 'sk');
        if (!cloudSkillIds.has(id)) {
          batch.set(doc(db, 'skills', id), sanitizeSkillPayload({ ...sk, id }, idx));
          writes++;
        }
      });
    } else if (target === 'timeline') {
      timelineItems.forEach((t, idx) => {
        const id = sanitizeId(t.id, 'time');
        if (!cloudTimelineIds.has(id)) {
          batch.set(doc(db, 'timeline', id), sanitizeTimelinePayload({ ...t, id }, idx));
          writes++;
        }
      });
    }

    if (writes > 0) {
      await batch.commit();
    }
  };

  // ==========================================================================
  // CRUD & REORDER ACTIONS (Local immediately + Cloud when authorized)
  // ==========================================================================
  const updateSiteInfo = async (info: Partial<SiteInfo>) => {
    const merged: SiteInfo = { ...siteInfo, ...info };
    setSiteInfo(merged);
    safeSaveLocal('portfolio_site_info', merged);

    if (!isCloudAdminAuthorized) {
      showToast('Site info saved locally');
      return;
    }

    try {
      await setDoc(doc(db, 'siteConfig', 'main'), sanitizeSiteInfoPayload(merged));
      showToast('Site info synced to cloud database');
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'siteConfig/main');
    }
  };

  const addProject = async (project: Omit<Project, 'id'>) => {
    const id = `proj-${Date.now()}`;
    const newProj: Project = { ...project, id, order: 0, createdAt: new Date().toISOString() };
    const updatedList = [newProj, ...projects].map((p, idx) => ({ ...p, order: idx }));
    setProjects(updatedList);
    safeSaveLocal('portfolio_projects', updatedList);

    if (!isCloudAdminAuthorized) {
      showToast('Project saved locally');
      return;
    }

    try {
      const batch = writeBatch(db);
      updatedList.forEach((p, idx) => {
        const pid = sanitizeId(p.id, 'proj');
        if (pid === id || !cloudProjectIds.has(pid)) {
          batch.set(doc(db, 'projects', pid), sanitizeProjectPayload({ ...p, id: pid }, idx));
        } else {
          batch.update(doc(db, 'projects', pid), {
            order: idx,
            updatedAt: new Date().toISOString().slice(0, 64),
          });
        }
      });
      await batch.commit();
      showToast('Project saved & synced across all pages');
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `projects/${id}`);
    }
  };

  const updateProject = async (id: string, updated: Partial<Project>) => {
    const idx = projects.findIndex((p) => p.id === id);
    const existing = idx >= 0 ? projects[idx] : undefined;
    if (!existing) return;

    const merged: Project = { ...existing, ...updated };
    const nextList = projects.map((p) => (p.id === id ? merged : p));
    setProjects(nextList);
    safeSaveLocal('portfolio_projects', nextList);

    if (!isCloudAdminAuthorized) {
      showToast('Project updated locally');
      return;
    }

    try {
      await ensureCollectionInCloud('projects');
      if (cloudProjectIds.has(id)) {
        await updateDoc(
          doc(db, 'projects', id),
          sanitizeProjectPayload(merged, idx >= 0 ? idx : 0, { includeIdAndCreated: false })
        );
      } else {
        await setDoc(
          doc(db, 'projects', id),
          sanitizeProjectPayload(merged, idx >= 0 ? idx : 0, { includeIdAndCreated: true })
        );
      }
      showToast('Project updated & synced');
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `projects/${id}`);
    }
  };

  const deleteProject = async (id: string) => {
    const remaining = projects.filter((p) => p.id !== id);
    setProjects(remaining);
    safeSaveLocal('portfolio_projects', remaining);

    if (!isCloudAdminAuthorized) {
      showToast('Project removed locally');
      return;
    }

    try {
      await ensureCollectionInCloud('projects');
      await deleteDoc(doc(db, 'projects', id));
      showToast('Project removed from cloud');
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `projects/${id}`);
    }
  };

  const persistProjectOrders = async (ordered: Project[]) => {
    if (!isCloudAdminAuthorized) return;
    try {
      const batch = writeBatch(db);
      ordered.forEach((p, idx) => {
        const pid = sanitizeId(p.id, 'proj');
        if (cloudProjectIds.has(pid)) {
          batch.update(doc(db, 'projects', pid), {
            order: idx,
            updatedAt: new Date().toISOString().slice(0, 64),
          });
        } else {
          batch.set(doc(db, 'projects', pid), sanitizeProjectPayload({ ...p, id: pid }, idx));
        }
      });
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'projects');
    }
  };

  const moveProject = async (id: string, direction: 'up' | 'down') => {
    if (!isAdminAuthenticated) {
      showToast('Admin authorization required');
      return;
    }
    const index = projects.findIndex((p) => p.id === id);
    if (index === -1) return;
    const targetIndex = direction === 'up' ? index - 1 : index + 1;
    if (targetIndex < 0 || targetIndex >= projects.length) return;

    const next = [...projects];
    const [moved] = next.splice(index, 1);
    next.splice(targetIndex, 0, moved);
    const reindexed = next.map((p, idx) => ({ ...p, order: idx }));
    setProjects(reindexed);
    safeSaveLocal('portfolio_projects', reindexed);
    showToast(`Project moved ${direction}`);
    await persistProjectOrders(reindexed);
  };

  const reorderProjects = async (startIndex: number, endIndex: number) => {
    if (!isAdminAuthenticated) {
      showToast('Admin authorization required');
      return;
    }
    if (startIndex === endIndex) return;
    if (
      startIndex < 0 ||
      startIndex >= projects.length ||
      endIndex < 0 ||
      endIndex >= projects.length
    ) {
      return;
    }
    const next = [...projects];
    const [moved] = next.splice(startIndex, 1);
    next.splice(endIndex, 0, moved);
    const reindexed = next.map((p, idx) => ({ ...p, order: idx }));
    setProjects(reindexed);
    safeSaveLocal('portfolio_projects', reindexed);
    showToast('Projects reordered successfully');
    await persistProjectOrders(reindexed);
  };

  // SERVICES
  const updateService = async (id: string, updated: Partial<Service>) => {
    const idx = services.findIndex((s) => s.id === id);
    const existing = idx >= 0 ? services[idx] : undefined;
    if (!existing) return;
    const merged = { ...existing, ...updated };
    const nextList = services.map((s) => (s.id === id ? merged : s));
    setServices(nextList);
    safeSaveLocal('portfolio_services', nextList);

    if (!isCloudAdminAuthorized) {
      showToast('Service updated locally');
      return;
    }

    try {
      await ensureCollectionInCloud('services');
      await updateDoc(doc(db, 'services', id), sanitizeServicePayload(merged, idx, false));
      showToast('Service updated');
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `services/${id}`);
    }
  };

  const addService = async (service: Omit<Service, 'id'>) => {
    const id = `srv-${Date.now()}`;
    const newService: Service = { ...service, id, order: services.length };
    const nextList = [...services, newService];
    setServices(nextList);
    safeSaveLocal('portfolio_services', nextList);

    if (!isCloudAdminAuthorized) {
      showToast('Service added locally');
      return;
    }

    try {
      await ensureCollectionInCloud('services');
      await setDoc(doc(db, 'services', id), sanitizeServicePayload(newService, services.length));
      showToast('Service added');
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `services/${id}`);
    }
  };

  const deleteService = async (id: string) => {
    const remaining = services.filter((s) => s.id !== id);
    setServices(remaining);
    safeSaveLocal('portfolio_services', remaining);

    if (!isCloudAdminAuthorized) {
      showToast('Service removed locally');
      return;
    }

    try {
      await ensureCollectionInCloud('services');
      await deleteDoc(doc(db, 'services', id));
      showToast('Service removed');
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `services/${id}`);
    }
  };

  // SKILLS
  const updateSkill = async (id: string, updated: Partial<Skill>) => {
    const idx = skills.findIndex((sk) => sk.id === id);
    const existing = idx >= 0 ? skills[idx] : undefined;
    if (!existing) return;
    const merged = { ...existing, ...updated };
    const nextList = skills.map((sk) => (sk.id === id ? merged : sk));
    setSkills(nextList);
    safeSaveLocal('portfolio_skills', nextList);

    if (!isCloudAdminAuthorized) {
      showToast('Skill updated locally');
      return;
    }

    try {
      await ensureCollectionInCloud('skills');
      await updateDoc(doc(db, 'skills', id), sanitizeSkillPayload(merged, idx, false));
      showToast('Skill updated');
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `skills/${id}`);
    }
  };

  const addSkill = async (skill: Omit<Skill, 'id'>) => {
    const id = `sk-${Date.now()}`;
    const newSkill: Skill = { ...skill, id, order: skills.length };
    const nextList = [...skills, newSkill];
    setSkills(nextList);
    safeSaveLocal('portfolio_skills', nextList);

    if (!isCloudAdminAuthorized) {
      showToast('Skill added locally');
      return;
    }

    try {
      await ensureCollectionInCloud('skills');
      await setDoc(doc(db, 'skills', id), sanitizeSkillPayload(newSkill, skills.length));
      showToast('Skill added');
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `skills/${id}`);
    }
  };

  const deleteSkill = async (id: string) => {
    const remaining = skills.filter((sk) => sk.id !== id);
    setSkills(remaining);
    safeSaveLocal('portfolio_skills', remaining);

    if (!isCloudAdminAuthorized) {
      showToast('Skill deleted locally');
      return;
    }

    try {
      await ensureCollectionInCloud('skills');
      await deleteDoc(doc(db, 'skills', id));
      showToast('Skill deleted');
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `skills/${id}`);
    }
  };

  // GALLERY
  const addGalleryItem = async (item: Omit<GalleryItem, 'id'>) => {
    const processed = { ...item };
    const media = resolveGalleryMedia(processed);
    if (media.isVideo) {
      processed.category = 'Videos';
      if (!processed.videoUrl && processed.imageUrl) {
        processed.videoUrl = processed.imageUrl;
      }
      if (media.posterUrl) {
        processed.imageUrl = media.posterUrl;
      }
    }
    const id = `gal-${Date.now()}`;
    const newItem: GalleryItem = {
      ...processed,
      id,
      order: 0,
      createdAt: new Date().toISOString(),
    };
    const updatedList = [newItem, ...galleryItems].map((g, idx) => ({ ...g, order: idx }));
    setGalleryItems(updatedList);
    safeSaveLocal('portfolio_gallery', updatedList);

    if (!isCloudAdminAuthorized) {
      showToast(media.isVideo ? 'Video artifact saved locally' : 'Gallery item saved locally');
      return;
    }

    try {
      const batch = writeBatch(db);
      updatedList.forEach((g, idx) => {
        const gid = sanitizeId(g.id, 'gal');
        if (gid === id || !cloudGalleryIds.has(gid)) {
          batch.set(doc(db, 'gallery', gid), sanitizeGalleryPayload({ ...g, id: gid }, idx));
        } else {
          batch.update(doc(db, 'gallery', gid), {
            order: idx,
            updatedAt: new Date().toISOString().slice(0, 64),
          });
        }
      });
      await batch.commit();
      showToast(media.isVideo ? 'Video artifact added & synced' : 'Gallery item added & synced');
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `gallery/${id}`);
    }
  };

  const updateGalleryItem = async (id: string, updated: Partial<GalleryItem>) => {
    const idx = galleryItems.findIndex((g) => g.id === id);
    const existing = idx >= 0 ? galleryItems[idx] : undefined;
    if (!existing) return;

    const merged = { ...existing, ...updated };
    const media = resolveGalleryMedia(merged);
    if (media.isVideo) {
      merged.category = 'Videos';
      if (!merged.videoUrl && merged.imageUrl) {
        merged.videoUrl = merged.imageUrl;
      }
      if (media.posterUrl) {
        merged.imageUrl = media.posterUrl;
      }
    }

    const nextList = galleryItems.map((g) => (g.id === id ? merged : g));
    setGalleryItems(nextList);
    safeSaveLocal('portfolio_gallery', nextList);

    if (!isCloudAdminAuthorized) {
      showToast('Gallery item updated locally');
      return;
    }

    try {
      await ensureCollectionInCloud('gallery');
      if (cloudGalleryIds.has(id)) {
        await updateDoc(
          doc(db, 'gallery', id),
          sanitizeGalleryPayload(merged, idx >= 0 ? idx : 0, { includeIdAndCreated: false })
        );
      } else {
        await setDoc(
          doc(db, 'gallery', id),
          sanitizeGalleryPayload(merged, idx >= 0 ? idx : 0, { includeIdAndCreated: true })
        );
      }
      showToast('Gallery item updated & synced');
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `gallery/${id}`);
    }
  };

  const deleteGalleryItem = async (id: string) => {
    const remaining = galleryItems.filter((g) => g.id !== id);
    setGalleryItems(remaining);
    safeSaveLocal('portfolio_gallery', remaining);

    if (!isCloudAdminAuthorized) {
      showToast('Gallery item removed locally');
      return;
    }

    try {
      await ensureCollectionInCloud('gallery');
      await deleteDoc(doc(db, 'gallery', id));
      showToast('Gallery item removed');
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `gallery/${id}`);
    }
  };

  const persistGalleryOrders = async (ordered: GalleryItem[]) => {
    if (!isCloudAdminAuthorized) return;
    try {
      const batch = writeBatch(db);
      ordered.forEach((g, idx) => {
        const gid = sanitizeId(g.id, 'gal');
        if (cloudGalleryIds.has(gid)) {
          batch.update(doc(db, 'gallery', gid), {
            order: idx,
            updatedAt: new Date().toISOString().slice(0, 64),
          });
        } else {
          batch.set(doc(db, 'gallery', gid), sanitizeGalleryPayload({ ...g, id: gid }, idx));
        }
      });
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'gallery');
    }
  };

  const moveGalleryItem = async (
    id: string,
    direction: 'up' | 'down' | 'left' | 'right'
  ) => {
    if (!isAdminAuthenticated) {
      showToast('Admin authorization required');
      return;
    }
    const index = galleryItems.findIndex((g) => g.id === id);
    if (index === -1) return;
    const isEarlier = direction === 'up' || direction === 'left';
    const targetIndex = isEarlier ? index - 1 : index + 1;
    if (targetIndex < 0 || targetIndex >= galleryItems.length) return;

    const next = [...galleryItems];
    const [moved] = next.splice(index, 1);
    next.splice(targetIndex, 0, moved);
    const reindexed = next.map((g, idx) => ({ ...g, order: idx }));
    setGalleryItems(reindexed);
    safeSaveLocal('portfolio_gallery', reindexed);
    showToast('Gallery item moved');
    await persistGalleryOrders(reindexed);
  };

  const reorderGalleryItems = async (startIndex: number, endIndex: number) => {
    if (!isAdminAuthenticated) {
      showToast('Admin authorization required');
      return;
    }
    if (startIndex === endIndex) return;
    if (
      startIndex < 0 ||
      startIndex >= galleryItems.length ||
      endIndex < 0 ||
      endIndex >= galleryItems.length
    ) {
      return;
    }
    const next = [...galleryItems];
    const [moved] = next.splice(startIndex, 1);
    next.splice(endIndex, 0, moved);
    const reindexed = next.map((g, idx) => ({ ...g, order: idx }));
    setGalleryItems(reindexed);
    safeSaveLocal('portfolio_gallery', reindexed);
    showToast('Gallery items reordered successfully');
    await persistGalleryOrders(reindexed);
  };

  // TIMELINE
  const addTimelineItem = async (item: Omit<TimelineItem, 'id'>) => {
    const id = `time-${Date.now()}`;
    const newItem: TimelineItem = { ...item, id, order: 0 };
    const updatedList = [newItem, ...timelineItems].map((t, idx) => ({ ...t, order: idx }));
    setTimelineItems(updatedList);
    safeSaveLocal('portfolio_timeline', updatedList);

    if (!isCloudAdminAuthorized) {
      showToast('Timeline entry added locally');
      return;
    }

    try {
      const batch = writeBatch(db);
      updatedList.forEach((t, idx) => {
        const tid = sanitizeId(t.id, 'time');
        if (tid === id || !cloudTimelineIds.has(tid)) {
          batch.set(doc(db, 'timeline', tid), sanitizeTimelinePayload({ ...t, id: tid }, idx));
        } else {
          batch.update(doc(db, 'timeline', tid), { order: idx });
        }
      });
      await batch.commit();
      showToast('Timeline entry added');
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `timeline/${id}`);
    }
  };

  const updateTimelineItem = async (id: string, updated: Partial<TimelineItem>) => {
    const idx = timelineItems.findIndex((t) => t.id === id);
    const existing = idx >= 0 ? timelineItems[idx] : undefined;
    if (!existing) return;
    const merged = { ...existing, ...updated };
    const nextList = timelineItems.map((t) => (t.id === id ? merged : t));
    setTimelineItems(nextList);
    safeSaveLocal('portfolio_timeline', nextList);

    if (!isCloudAdminAuthorized) {
      showToast('Timeline entry updated locally');
      return;
    }

    try {
      await ensureCollectionInCloud('timeline');
      await updateDoc(doc(db, 'timeline', id), sanitizeTimelinePayload(merged, idx, false));
      showToast('Timeline entry updated');
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `timeline/${id}`);
    }
  };

  const deleteTimelineItem = async (id: string) => {
    const remaining = timelineItems.filter((t) => t.id !== id);
    setTimelineItems(remaining);
    safeSaveLocal('portfolio_timeline', remaining);

    if (!isCloudAdminAuthorized) {
      showToast('Timeline entry removed locally');
      return;
    }

    try {
      await ensureCollectionInCloud('timeline');
      await deleteDoc(doc(db, 'timeline', id));
      showToast('Timeline entry removed');
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `timeline/${id}`);
    }
  };

  // CONTACT SUBMISSIONS (E2E Encrypted in sealedInquiries + passcode vault state)
  const persistVaultState = async (
    nextReadIds: Set<string>,
    nextDeletedIds: Set<string>
  ) => {
    if (!vaultSession) return;
    try {
      const encrypted = await encryptVaultState(
        {
          readIds: Array.from(nextReadIds),
          deletedIds: Array.from(nextDeletedIds),
        },
        vaultSession.wrappingKey
      );
      await updateDoc(doc(db, 'adminKeyVault', vaultSession.verifierHash), {
        encryptedState: encrypted.encryptedState,
        stateIv: encrypted.stateIv,
        updatedAt: new Date().toISOString().slice(0, 64),
      });
    } catch (error) {
      handleFirestoreError(
        error,
        OperationType.UPDATE,
        `adminKeyVault/${vaultSession.verifierHash}`
      );
    }
  };

  const submitContact = async (
    submission: Omit<ContactSubmission, 'id' | 'createdAt' | 'read'>
  ) => {
    const id = `sub-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const newSubmission: ContactSubmission = {
      ...submission,
      id,
      createdAt: new Date().toISOString(),
      read: false,
    };
    const sanitized = sanitizeContactPayload(newSubmission);

    let configData: { keyId?: string; publicKeyN?: string; publicKeyE?: string } | null = null;
    try {
      const configSnap = await getDocFromServer(doc(db, 'inquiryConfig', 'active'));
      if (configSnap.exists()) {
        configData = configSnap.data() as {
          keyId?: string;
          publicKeyN?: string;
          publicKeyE?: string;
        };
      }
    } catch {
      try {
        const cachedSnap = await getDoc(doc(db, 'inquiryConfig', 'active'));
        if (cachedSnap.exists()) {
          configData = cachedSnap.data() as {
            keyId?: string;
            publicKeyN?: string;
            publicKeyE?: string;
          };
        }
      } catch {
        // fallback below
      }
    }

    if (configData?.keyId && configData?.publicKeyN && configData?.publicKeyE) {
      try {
        const sealed = await sealInquiryPayload(
          sanitized,
          configData.publicKeyN,
          configData.publicKeyE
        );
        await setDoc(doc(db, 'sealedInquiries', id), {
          id,
          keyId: configData.keyId,
          wrappedKey: sealed.wrappedKey,
          iv: sealed.iv,
          ciphertext: sealed.ciphertext,
          createdAt: String(sanitized.createdAt || newSubmission.createdAt),
        });
        setSessionInquiryCount((prev) => prev + 1);
        return;
      } catch (error) {
        handleFirestoreError(error, OperationType.CREATE, `sealedInquiries/${id}`);
      }
    }

    try {
      await setDoc(doc(db, 'contactSubmissions', id), sanitized);
      setPendingSessionSubmissions((prev) => [newSubmission, ...prev]);
      setSessionInquiryCount((prev) => prev + 1);
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `contactSubmissions/${id}`);
    }
  };

  const markContactRead = async (id: string, read: boolean) => {
    const nextRead = new Set<string>(vaultReadIds);
    if (read) {
      nextRead.add(id);
    } else {
      nextRead.delete(id);
    }
    setVaultReadIds(nextRead);
    setContactSubmissions((prev) => prev.map((c) => (c.id === id ? { ...c, read } : c)));

    await persistVaultState(nextRead, vaultDeletedIds);

    if (isCloudAdminAuthorized && cloudContactSubmissions.some((c) => c.id === id)) {
      try {
        await updateDoc(doc(db, 'contactSubmissions', id), { read: Boolean(read) });
      } catch {
        // ignore if legacy doc does not exist
      }
    }
  };

  const deleteContactSubmission = async (id: string) => {
    const nextDeleted = new Set<string>(vaultDeletedIds);
    nextDeleted.add(id);
    const nextRead = new Set<string>(vaultReadIds);
    nextRead.delete(id);
    setVaultDeletedIds(nextDeleted);
    setVaultReadIds(nextRead);
    setPendingSessionSubmissions((prev) => prev.filter((c) => c.id !== id));
    setContactSubmissions((prev) => prev.filter((c) => c.id !== id));

    await persistVaultState(nextRead, nextDeleted);

    if (isCloudAdminAuthorized) {
      try {
        if (sealedDocs.some((d) => d.id === id)) {
          await deleteDoc(doc(db, 'sealedInquiries', id));
        }
        if (cloudContactSubmissions.some((c) => c.id === id)) {
          await deleteDoc(doc(db, 'contactSubmissions', id));
        }
      } catch {
        // already persisted in encrypted vault state
      }
    }
    showToast('Inquiry deleted permanently');
  };

  const clearAllContactSubmissions = async () => {
    const toDelete = [...contactSubmissions];
    const nextDeleted = new Set<string>(vaultDeletedIds);
    toDelete.forEach((sub) => nextDeleted.add(sub.id));
    const nextRead = new Set<string>();
    setVaultDeletedIds(nextDeleted);
    setVaultReadIds(nextRead);
    setPendingSessionSubmissions([]);
    setContactSubmissions([]);

    await persistVaultState(nextRead, nextDeleted);

    if (isCloudAdminAuthorized) {
      try {
        const batch = writeBatch(db);
        let ops = 0;
        toDelete.forEach((sub) => {
          if (sealedDocs.some((d) => d.id === sub.id)) {
            batch.delete(doc(db, 'sealedInquiries', sub.id));
            ops++;
          }
          if (cloudContactSubmissions.some((c) => c.id === sub.id)) {
            batch.delete(doc(db, 'contactSubmissions', sub.id));
            ops++;
          }
        });
        if (ops > 0) await batch.commit();
      } catch {
        // already persisted in encrypted vault state
      }
    }
    showToast('All client inquiries cleared');
  };

  // ==========================================================================
  // PASSCODE ADMIN AUTHENTICATION (Express Server + Firestore Cloud Verifier)
  // ==========================================================================
  const parseJsonSafely = async (
    res: Response
  ): Promise<{ ok?: boolean; token?: string; error?: string } | null> => {
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      return null;
    }
    try {
      return (await res.json()) as { ok?: boolean; token?: string; error?: string };
    } catch {
      return null;
    }
  };

  const ensureInquiryVault = async (passcode: string): Promise<void> => {
    try {
      const verifierHash = await derivePasscodeVerifierHash(passcode);
      const wrappingKey = await derivePasscodeWrappingKey(passcode);

      let metaSnap;
      try {
        metaSnap = await getDocFromServer(doc(db, 'adminAuthStatus', 'meta'));
      } catch {
        metaSnap = await getDoc(doc(db, 'adminAuthStatus', 'meta'));
      }

      if (!metaSnap.exists()) {
        const claimBatch = writeBatch(db);
        claimBatch.set(doc(db, 'adminAuth', 'passcode'), {
          id: 'passcode',
          verifierHash,
          updatedAt: new Date().toISOString().slice(0, 64),
        });
        claimBatch.set(doc(db, 'adminAuthStatus', 'meta'), {
          id: 'meta',
          initialized: true,
        });
        await claimBatch.commit();
      } else {
        try {
          await getDocFromServer(doc(db, 'adminVerifications', verifierHash));
        } catch {
          return;
        }
      }

      const vaultRef = doc(db, 'adminKeyVault', verifierHash);
      const vaultSnap = await getDocFromServer(vaultRef);

      let activeKeyId = '';
      let activePubN = '';
      let activePubE = '';

      if (vaultSnap.exists()) {
        const data = vaultSnap.data() as {
          keyId: string;
          wrappedPrivateKey: string;
          privateKeyIv: string;
          encryptedState?: string;
          stateIv?: string;
        };
        const privateKey = await unwrapPrivateKey(
          data.wrappedPrivateKey,
          data.privateKeyIv,
          wrappingKey
        );
        const state = await decryptVaultState(
          data.encryptedState || '',
          data.stateIv || '',
          wrappingKey
        );
        setVaultReadIds(new Set(state.readIds));
        setVaultDeletedIds(new Set(state.deletedIds));
        setVaultSession({ verifierHash, wrappingKey, privateKey });

        try {
          const cfgSnap = await getDocFromServer(doc(db, 'inquiryConfig', 'active'));
          if (cfgSnap.exists()) {
            const cfg = cfgSnap.data() as { keyId: string; publicKeyN: string; publicKeyE: string };
            activeKeyId = cfg.keyId;
            activePubN = cfg.publicKeyN;
            activePubE = cfg.publicKeyE;
          }
        } catch {
          // ignore
        }
      } else {
        const generated = await generateInquiryKeyPair();
        const wrapped = await wrapPrivateKey(generated.pkcs8PrivateKey, wrappingKey);
        const emptyState = await encryptVaultState({ readIds: [], deletedIds: [] }, wrappingKey);
        const nowIso = new Date().toISOString().slice(0, 64);

        const initBatch = writeBatch(db);
        initBatch.set(doc(db, 'inquiryConfig', 'active'), {
          id: 'active',
          keyId: generated.keyId,
          publicKeyN: generated.publicKeyN,
          publicKeyE: generated.publicKeyE,
          updatedAt: nowIso,
        });
        initBatch.set(vaultRef, {
          id: verifierHash,
          keyId: generated.keyId,
          wrappedPrivateKey: wrapped.wrappedPrivateKey,
          privateKeyIv: wrapped.privateKeyIv,
          encryptedState: emptyState.encryptedState,
          stateIv: emptyState.stateIv,
          updatedAt: nowIso,
        });
        await initBatch.commit();

        activeKeyId = generated.keyId;
        activePubN = generated.publicKeyN;
        activePubE = generated.publicKeyE;
        setVaultReadIds(new Set());
        setVaultDeletedIds(new Set());
        setVaultSession({
          verifierHash,
          wrappingKey,
          privateKey: generated.privateKey,
        });
      }

      if (pendingSessionSubmissions.length > 0 && activeKeyId && activePubN && activePubE) {
        const toSeal = [...pendingSessionSubmissions];
        for (const sub of toSeal) {
          try {
            const sanitized = sanitizeContactPayload(sub);
            const sealed = await sealInquiryPayload(sanitized, activePubN, activePubE);
            await setDoc(doc(db, 'sealedInquiries', sub.id), {
              id: sub.id,
              keyId: activeKeyId,
              wrappedKey: sealed.wrappedKey,
              iv: sealed.iv,
              ciphertext: sealed.ciphertext,
              createdAt: String(sanitized.createdAt || sub.createdAt),
            });
          } catch {
            // keep in pendingSessionSubmissions if sealing fails
          }
        }
        setPendingSessionSubmissions([]);
      }
    } catch (err) {
      console.error('Failed to unlock inquiry vault:', err);
    }
  };

  const firestoreClaimPasscode = async (trimmed: string): Promise<AuthResult> => {
    if (trimmed.length < 4 || trimmed.length > 128) {
      return { ok: false, error: 'Passcode must be between 4 and 128 characters.' };
    }
    try {
      const verifierHash = await derivePasscodeVerifierHash(trimmed);
      const batch = writeBatch(db);
      batch.set(doc(db, 'adminAuth', 'passcode'), {
        id: 'passcode',
        verifierHash,
        updatedAt: new Date().toISOString().slice(0, 64),
      });
      batch.set(doc(db, 'adminAuthStatus', 'meta'), {
        id: 'meta',
        initialized: true,
      });
      await batch.commit();
      await ensureInquiryVault(trimmed);
      setAdminToken('cloud-verified');
      setAdminAuthProvider('firestore');
      setAdminAuthMode('login');
      showToast('Admin passcode set & portal unlocked');
      return { ok: true };
    } catch (err) {
      const code = (err as { code?: string })?.code || '';
      if (code === 'permission-denied') {
        setAdminAuthProvider('firestore');
        setAdminAuthMode('login');
        return firestoreLoginWithPasscode(trimmed);
      }
      return { ok: false, error: 'Unable to initialize cloud passcode. Please try again.' };
    }
  };

  const firestoreLoginWithPasscode = async (trimmed: string): Promise<AuthResult> => {
    try {
      const metaSnap = await getDocFromServer(doc(db, 'adminAuthStatus', 'meta'));
      if (!metaSnap.exists()) {
        setAdminAuthProvider('firestore');
        setAdminAuthMode('claim');
        return firestoreClaimPasscode(trimmed);
      }
      const verifierHash = await derivePasscodeVerifierHash(trimmed);
      await getDocFromServer(doc(db, 'adminVerifications', verifierHash));
      await ensureInquiryVault(trimmed);
      setAdminToken('cloud-verified');
      setAdminAuthProvider('firestore');
      setAdminAuthMode('login');
      showToast('Admin Portal unlocked');
      return { ok: true };
    } catch (err) {
      const code = (err as { code?: string })?.code || '';
      if (code === 'permission-denied') {
        return { ok: false, error: 'Invalid administrator passcode. Please try again.' };
      }
      return { ok: false, error: 'Unable to verify passcode right now. Please try again.' };
    }
  };

  const adminLoginWithPasscode = async (passcode: string): Promise<AuthResult> => {
    const trimmed = passcode.trim();
    if (!trimmed) {
      return { ok: false, error: 'Please enter the administrator passcode.' };
    }
    if (adminAuthProvider === 'firestore') {
      return firestoreLoginWithPasscode(trimmed);
    }
    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: trimmed }),
      });
      const data = await parseJsonSafely(res);
      if (!data) {
        setIsAdminBackendAvailable(false);
        setAdminAuthProvider('firestore');
        return firestoreLoginWithPasscode(trimmed);
      }
      setIsAdminBackendAvailable(true);
      if (!res.ok || !data.token) {
        if (res.status === 409) {
          setAdminAuthMode('claim');
          return adminClaimPasscode(trimmed);
        }
        return { ok: false, error: data.error || 'Invalid administrator passcode.' };
      }
      await ensureInquiryVault(trimmed);
      setAdminToken(data.token);
      setAdminAuthMode('login');
      showToast('Admin Portal unlocked');
      return { ok: true };
    } catch {
      setIsAdminBackendAvailable(false);
      setAdminAuthProvider('firestore');
      return firestoreLoginWithPasscode(trimmed);
    }
  };

  const adminClaimPasscode = async (passcode: string): Promise<AuthResult> => {
    const trimmed = passcode.trim();
    if (!trimmed) {
      return { ok: false, error: 'Please enter an administrator passcode.' };
    }
    if (adminAuthProvider === 'firestore') {
      return firestoreClaimPasscode(trimmed);
    }
    try {
      const res = await fetch('/api/admin/claim', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: trimmed }),
      });
      const data = await parseJsonSafely(res);
      if (!data) {
        setIsAdminBackendAvailable(false);
        setAdminAuthProvider('firestore');
        return firestoreClaimPasscode(trimmed);
      }
      setIsAdminBackendAvailable(true);
      if (res.status === 403) {
        setAdminAuthMode('login');
        return adminLoginWithPasscode(trimmed);
      }
      if (!res.ok || !data.token) {
        return { ok: false, error: data.error || 'Failed to set admin passcode.' };
      }
      await ensureInquiryVault(trimmed);
      setAdminToken(data.token);
      setAdminAuthMode('login');
      showToast('Admin passcode set & portal unlocked');
      return { ok: true };
    } catch {
      setIsAdminBackendAvailable(false);
      setAdminAuthProvider('firestore');
      return firestoreClaimPasscode(trimmed);
    }
  };

  const resetCloudPasscode = async (): Promise<AuthResult> => {
    try {
      const credential = await signInWithPopup(auth, googleProvider);
      const user = credential.user;
      const email = user.email?.toLowerCase() || '';
      if (email !== ADMIN_EMAIL || !user.emailVerified) {
        await signOut(auth);
        return {
          ok: false,
          error: `Only the portfolio owner (${ADMIN_EMAIL}) can reset the live passcode.`,
        };
      }
      const batch = writeBatch(db);
      batch.delete(doc(db, 'adminAuth', 'passcode'));
      batch.delete(doc(db, 'adminAuthStatus', 'meta'));
      batch.delete(doc(db, 'inquiryConfig', 'active'));
      await batch.commit();
      setAdminAuthProvider('firestore');
      setAdminAuthMode('claim');
      showToast('Live passcode reset — enter your new passcode');
      return { ok: true };
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Unable to reset live passcode.';
      return { ok: false, error: msg };
    }
  };

  const adminLogout = async () => {
    setAdminToken(null);
    setVaultSession(null);
    setSealedDocs([]);
    setVaultReadIds(new Set());
    setVaultDeletedIds(new Set());
    decryptedCacheRef.current.clear();
    setContactSubmissions([]);
    showToast('Locked Admin Portal');
  };

  // OPTIONAL CLOUD SYNC GOOGLE AUTH (Inside already-unlocked Admin Portal)
  const connectCloudSync = async (): Promise<AuthResult> => {
    try {
      const credential = await signInWithPopup(auth, googleProvider);
      const user = credential.user;
      const email = user.email?.toLowerCase() || '';

      if (email !== ADMIN_EMAIL || !user.emailVerified) {
        await signOut(auth);
        return {
          ok: false,
          error: `Please sign in with the portfolio owner Google account (${ADMIN_EMAIL}) to load live inquiries and sync changes.`,
        };
      }

      migrationAttemptedRef.current = false;
      showToast('Firebase connected • Live inquiries & cloud sync active');
      return { ok: true };
    } catch (error) {
      const code = (error as { code?: string })?.code || '';
      if (code === 'auth/popup-blocked') {
        return {
          ok: false,
          error: 'Google sign-in popup was blocked by your browser. Please allow popups for this site and try again.',
        };
      }
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        return {
          ok: false,
          error: 'Google sign-in was cancelled before finishing. Please click Connect Firebase again.',
        };
      }
      if (code === 'auth/unauthorized-domain') {
        return {
          ok: false,
          error: `This domain (${window.location.hostname}) is not authorized in Firebase Authentication settings yet.`,
        };
      }
      const msg = error instanceof Error ? error.message : 'Google Cloud Sync connection failed.';
      return { ok: false, error: msg };
    }
  };

  const disconnectCloudSync = async () => {
    try {
      await signOut(auth);
      migrationAttemptedRef.current = false;
      showToast('Cloud Sync disconnected');
    } catch (error) {
      console.error('Sign out error:', error);
    }
  };

  const openProjectModal = (project: Project) => setSelectedProject(project);
  const closeProjectModal = () => setSelectedProject(null);

  const openGalleryLightbox = (index: number) => setSelectedGalleryIndex(index);
  const closeGalleryLightbox = () => setSelectedGalleryIndex(null);

  const openHireMe = () => setIsHireMeOpen(true);
  const closeHireMe = () => setIsHireMeOpen(false);

  const resetAllToDefault = async () => {
    if (!isAdminAuthenticated) {
      showToast('Admin authorization required');
      return;
    }

    setSiteInfo(initialSiteInfo);
    setProjects(initialProjects);
    setServices(initialServices);
    setSkills(initialSkills);
    setGalleryItems(initialGalleryItems);
    setTimelineItems(initialTimeline);

    safeSaveLocal('portfolio_site_info', initialSiteInfo);
    safeSaveLocal('portfolio_projects', initialProjects);
    safeSaveLocal('portfolio_services', initialServices);
    safeSaveLocal('portfolio_skills', initialSkills);
    safeSaveLocal('portfolio_gallery', initialGalleryItems);
    safeSaveLocal('portfolio_timeline', initialTimeline);

    if (!isCloudAdminAuthorized) {
      showToast('Portfolio data reset locally');
      return;
    }

    try {
      const [projSnap, galSnap, srvSnap, skSnap, timeSnap] = await Promise.all([
        getDocs(collection(db, 'projects')),
        getDocs(collection(db, 'gallery')),
        getDocs(collection(db, 'services')),
        getDocs(collection(db, 'skills')),
        getDocs(collection(db, 'timeline')),
      ]);

      const batch = writeBatch(db);
      projSnap.docs.forEach((d) => batch.delete(d.ref));
      galSnap.docs.forEach((d) => batch.delete(d.ref));
      srvSnap.docs.forEach((d) => batch.delete(d.ref));
      skSnap.docs.forEach((d) => batch.delete(d.ref));
      timeSnap.docs.forEach((d) => batch.delete(d.ref));

      batch.set(doc(db, 'siteConfig', 'main'), sanitizeSiteInfoPayload(initialSiteInfo));
      initialProjects.forEach((p, idx) =>
        batch.set(doc(db, 'projects', p.id), sanitizeProjectPayload(p, idx))
      );
      initialServices.forEach((s, idx) =>
        batch.set(doc(db, 'services', s.id), sanitizeServicePayload(s, idx))
      );
      initialSkills.forEach((sk, idx) =>
        batch.set(doc(db, 'skills', sk.id), sanitizeSkillPayload(sk, idx))
      );
      initialGalleryItems.forEach((g, idx) =>
        batch.set(doc(db, 'gallery', g.id), sanitizeGalleryPayload(g, idx))
      );
      initialTimeline.forEach((t, idx) =>
        batch.set(doc(db, 'timeline', t.id), sanitizeTimelinePayload(t, idx))
      );

      await batch.commit();
      showToast('All portfolio data reset to showcase defaults');
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'resetAllToDefault');
    }
  };

  return (
    <PortfolioContext.Provider
      value={{
        activePage,
        setActivePage,
        siteInfo,
        updateSiteInfo,
        projects,
        addProject,
        updateProject,
        deleteProject,
        moveProject,
        reorderProjects,
        services,
        updateService,
        addService,
        deleteService,
        skills,
        updateSkill,
        addSkill,
        deleteSkill,
        galleryItems,
        addGalleryItem,
        updateGalleryItem,
        deleteGalleryItem,
        moveGalleryItem,
        reorderGalleryItems,
        timelineItems,
        addTimelineItem,
        updateTimelineItem,
        deleteTimelineItem,
        contactSubmissions,
        sessionInquiryCount,
        submitContact,
        markContactRead,
        deleteContactSubmission,
        clearAllContactSubmissions,
        isAdminAuthenticated,
        isAuthReady,
        adminAuthMode,
        isAdminBackendAvailable,
        adminLoginWithPasscode,
        adminClaimPasscode,
        resetCloudPasscode,
        adminLogout,
        isCloudAdminAuthorized,
        authUser,
        connectCloudSync,
        disconnectCloudSync,
        syncLocalToCloud,
        localUnsyncedCount,
        isSyncingCloud,
        selectedProject,
        openProjectModal,
        closeProjectModal,
        selectedGalleryIndex,
        openGalleryLightbox,
        closeGalleryLightbox,
        isHireMeOpen,
        openHireMe,
        closeHireMe,
        toastMessage,
        showToast,
        resetAllToDefault,
        showSplash,
        setShowSplash,
      }}
    >
      {children}
    </PortfolioContext.Provider>
  );
};

export const usePortfolio = () => {
  const context = useContext(PortfolioContext);
  if (!context) {
    throw new Error('usePortfolio must be used within a PortfolioProvider');
  }
  return context;
};
