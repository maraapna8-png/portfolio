import firebaseConfig from '../../firebase-applet-config.json';
import { ContactSubmission } from '../types';

export interface VaultReadDeleteState {
  readIds: string[];
  deletedIds: string[];
}

export interface GeneratedInquiryKeyPair {
  keyId: string;
  publicKeyN: string;
  publicKeyE: string;
  privateKey: CryptoKey;
  pkcs8PrivateKey: ArrayBuffer;
}

const getSubtleCrypto = (): SubtleCrypto => {
  if (typeof window === 'undefined' || !window.crypto?.subtle) {
    throw new Error('Secure Web Crypto API is unavailable in this browser context.');
  }
  return window.crypto.subtle;
};

const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
};

const base64ToBytes = (b64: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(b64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

export async function derivePasscodeWrappingKey(passcode: string): Promise<CryptoKey> {
  const subtle = getSubtleCrypto();
  const encoder = new TextEncoder();
  const keyMaterial = await subtle.importKey(
    'raw',
    encoder.encode(passcode.trim()),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );
  const saltBytes = encoder.encode(
    `portfolio-admin-vault-v1:${firebaseConfig.projectId}:${firebaseConfig.firestoreDatabaseId}`
  );
  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: 100000,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function generateInquiryKeyPair(): Promise<GeneratedInquiryKeyPair> {
  const subtle = getSubtleCrypto();
  const keyPair = await subtle.generateKey(
    {
      name: 'RSA-OAEP',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['encrypt', 'decrypt']
  );

  const pubJwk = await subtle.exportKey('jwk', keyPair.publicKey);
  if (!pubJwk.n || !pubJwk.e) {
    throw new Error('Failed to export public RSA key parameters.');
  }

  const pkcs8PrivateKey = await subtle.exportKey('pkcs8', keyPair.privateKey);
  const randBytes = new Uint8Array(4);
  window.crypto.getRandomValues(randBytes);
  const suffix = Array.from(randBytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  return {
    keyId: `key-${Date.now().toString(36)}-${suffix}`,
    publicKeyN: pubJwk.n,
    publicKeyE: pubJwk.e,
    privateKey: keyPair.privateKey,
    pkcs8PrivateKey,
  };
}

export async function wrapPrivateKey(
  pkcs8PrivateKey: ArrayBuffer,
  wrappingKey: CryptoKey
): Promise<{ wrappedPrivateKey: string; privateKeyIv: string }> {
  const subtle = getSubtleCrypto();
  const iv = new Uint8Array(12);
  window.crypto.getRandomValues(iv);
  const encrypted = await subtle.encrypt(
    { name: 'AES-GCM', iv },
    wrappingKey,
    pkcs8PrivateKey
  );
  return {
    wrappedPrivateKey: bytesToBase64(new Uint8Array(encrypted)),
    privateKeyIv: bytesToBase64(iv),
  };
}

export async function unwrapPrivateKey(
  wrappedPrivateKeyB64: string,
  privateKeyIvB64: string,
  wrappingKey: CryptoKey
): Promise<CryptoKey> {
  const subtle = getSubtleCrypto();
  const encryptedBytes = base64ToBytes(wrappedPrivateKeyB64);
  const ivBytes = base64ToBytes(privateKeyIvB64);
  const pkcs8 = await subtle.decrypt(
    { name: 'AES-GCM', iv: ivBytes },
    wrappingKey,
    encryptedBytes
  );
  return subtle.importKey(
    'pkcs8',
    pkcs8,
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['decrypt']
  );
}

export async function encryptVaultState(
  state: VaultReadDeleteState,
  wrappingKey: CryptoKey
): Promise<{ encryptedState: string; stateIv: string }> {
  const subtle = getSubtleCrypto();
  const iv = new Uint8Array(12);
  window.crypto.getRandomValues(iv);
  const normalized: VaultReadDeleteState = {
    readIds: Array.from(new Set(state.readIds)).slice(-1000),
    deletedIds: Array.from(new Set(state.deletedIds)).slice(-1000),
  };
  const encoded = new TextEncoder().encode(JSON.stringify(normalized));
  const encrypted = await subtle.encrypt(
    { name: 'AES-GCM', iv },
    wrappingKey,
    encoded
  );
  return {
    encryptedState: bytesToBase64(new Uint8Array(encrypted)),
    stateIv: bytesToBase64(iv),
  };
}

export async function decryptVaultState(
  encryptedStateB64: string,
  stateIvB64: string,
  wrappingKey: CryptoKey
): Promise<VaultReadDeleteState> {
  if (!encryptedStateB64 || !stateIvB64) {
    return { readIds: [], deletedIds: [] };
  }
  const subtle = getSubtleCrypto();
  const decrypted = await subtle.decrypt(
    { name: 'AES-GCM', iv: base64ToBytes(stateIvB64) },
    wrappingKey,
    base64ToBytes(encryptedStateB64)
  );
  const parsed = JSON.parse(new TextDecoder().decode(decrypted)) as Partial<VaultReadDeleteState>;
  return {
    readIds: Array.isArray(parsed.readIds)
      ? parsed.readIds.filter((x): x is string => typeof x === 'string')
      : [],
    deletedIds: Array.isArray(parsed.deletedIds)
      ? parsed.deletedIds.filter((x): x is string => typeof x === 'string')
      : [],
  };
}

export async function sealInquiryPayload(
  payload: Record<string, unknown>,
  publicKeyN: string,
  publicKeyE: string
): Promise<{ wrappedKey: string; iv: string; ciphertext: string }> {
  const subtle = getSubtleCrypto();
  const pubKey = await subtle.importKey(
    'jwk',
    {
      kty: 'RSA',
      alg: 'RSA-OAEP-256',
      ext: true,
      n: publicKeyN,
      e: publicKeyE,
      key_ops: ['encrypt'],
    },
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['encrypt']
  );

  const rawAesKey = new Uint8Array(32);
  window.crypto.getRandomValues(rawAesKey);
  const aesKey = await subtle.importKey(
    'raw',
    rawAesKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );

  const iv = new Uint8Array(12);
  window.crypto.getRandomValues(iv);
  const encodedPayload = new TextEncoder().encode(JSON.stringify(payload));
  const encryptedPayload = await subtle.encrypt(
    { name: 'AES-GCM', iv },
    aesKey,
    encodedPayload
  );
  const wrappedKeyBuffer = await subtle.encrypt(
    { name: 'RSA-OAEP' },
    pubKey,
    rawAesKey
  );

  return {
    wrappedKey: bytesToBase64(new Uint8Array(wrappedKeyBuffer)),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(encryptedPayload)),
  };
}

export async function unsealInquiryPayload(
  docData: {
    id: string;
    wrappedKey: string;
    iv: string;
    ciphertext: string;
    createdAt: string;
  },
  privateKey: CryptoKey
): Promise<ContactSubmission | null> {
  try {
    const subtle = getSubtleCrypto();
    const rawAesKey = await subtle.decrypt(
      { name: 'RSA-OAEP' },
      privateKey,
      base64ToBytes(docData.wrappedKey)
    );
    const aesKey = await subtle.importKey(
      'raw',
      rawAesKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt']
    );
    const decryptedBuffer = await subtle.decrypt(
      { name: 'AES-GCM', iv: base64ToBytes(docData.iv) },
      aesKey,
      base64ToBytes(docData.ciphertext)
    );
    const parsed = JSON.parse(new TextDecoder().decode(decryptedBuffer)) as Partial<ContactSubmission>;
    return {
      id: typeof parsed.id === 'string' && parsed.id ? parsed.id : docData.id,
      fullName: typeof parsed.fullName === 'string' ? parsed.fullName : 'Visitor',
      email: typeof parsed.email === 'string' ? parsed.email : '',
      phone: typeof parsed.phone === 'string' ? parsed.phone : '',
      serviceRequired: typeof parsed.serviceRequired === 'string' ? parsed.serviceRequired : 'Web Development',
      projectBudget: typeof parsed.projectBudget === 'string' ? parsed.projectBudget : 'Custom',
      projectDetails: typeof parsed.projectDetails === 'string' ? parsed.projectDetails : '',
      message: typeof parsed.message === 'string' ? parsed.message : '',
      createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : docData.createdAt,
      read: false,
    };
  } catch {
    return null;
  }
}
