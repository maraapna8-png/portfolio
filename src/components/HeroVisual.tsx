import React, { useRef, useState } from 'react';
import { motion, useMotionValue, useSpring, useTransform } from 'motion/react';
import { Sparkles } from 'lucide-react';

export const HeroVisual: React.FC = () => {
  const cardRef = useRef<HTMLDivElement>(null);
  const [isHovered, setIsHovered] = useState(false);

  const mouseX = useMotionValue(0);
  const mouseY = useMotionValue(0);

  const springConfig = { stiffness: 180, damping: 20, mass: 0.6 };
  const smoothX = useSpring(mouseX, springConfig);
  const smoothY = useSpring(mouseY, springConfig);

  const rotateX = useTransform(smoothY, [-0.5, 0.5], [10, -10]);
  const rotateY = useTransform(smoothX, [-0.5, 0.5], [-10, 10]);

  const glareX = useTransform(smoothX, [-0.5, 0.5], ['15%', '85%']);
  const glareY = useTransform(smoothY, [-0.5, 0.5], ['15%', '85%']);
  const glareBackground = useTransform(
    [glareX, glareY],
    ([gx, gy]) =>
      `radial-gradient(circle at ${gx} ${gy}, rgba(56, 189, 248, 0.24) 0%, rgba(59, 130, 246, 0.08) 38%, transparent 70%)`
  );

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = cardRef.current?.getBoundingClientRect();
    if (!rect) return;
    const x = (e.clientX - rect.left) / rect.width - 0.5;
    const y = (e.clientY - rect.top) / rect.height - 0.5;
    mouseX.set(x);
    mouseY.set(y);
  };

  const handleMouseEnter = () => {
    setIsHovered(true);
  };

  const handleMouseLeave = () => {
    setIsHovered(false);
    mouseX.set(0);
    mouseY.set(0);
  };

  return (
    <div className="relative w-full max-w-[440px] lg:max-w-full mx-auto [perspective:1200px]">
      {/* Cinematic ambient aura & neon backlights */}
      <div className="absolute -top-12 -left-12 w-72 h-72 bg-blue-600/30 rounded-full blur-[100px] pointer-events-none" />
      <div className="absolute -bottom-10 -right-10 w-72 h-72 bg-indigo-600/25 rounded-full blur-[100px] pointer-events-none" />
      <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-80 h-80 bg-cyan-500/15 rounded-full blur-[120px] pointer-events-none" />

      {/* Interactive 3D Tilting Stage */}
      <motion.div
        ref={cardRef}
        onMouseMove={handleMouseMove}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        animate={{ y: isHovered ? -4 : [0, -6, 0] }}
        transition={
          isHovered
            ? { duration: 0.25 }
            : { duration: 5, repeat: Infinity, ease: 'easeInOut' }
        }
        style={{ rotateX, rotateY }}
        className="relative z-10 [transform-style:preserve-3d] cursor-pointer"
      >
        {/* Rear 3D Depth Backplate */}
        <div
          aria-hidden="true"
          className="absolute inset-0 translate-x-3 translate-y-3 rounded-2xl bg-gradient-to-br from-cyan-500/25 via-blue-600/20 to-indigo-600/30 border border-cyan-400/30 blur-[1px] [transform:translateZ(-36px)] pointer-events-none"
        />

        {/* Deep 3D Ambient Floor Shadow */}
        <div
          aria-hidden="true"
          className="absolute -inset-2 rounded-3xl bg-blue-950/80 blur-2xl opacity-80 [transform:translateZ(-48px)] pointer-events-none"
        />

        {/* Main 3D Portrait Card */}
        <div className="relative rounded-2xl p-[1.5px] bg-gradient-to-br from-cyan-400/60 via-blue-500/40 to-purple-500/50 shadow-[0_25px_60px_-15px_rgba(14,165,233,0.35)] [transform-style:preserve-3d]">
          <div className="relative rounded-2xl bg-[#080d1a]/95 backdrop-blur-xl overflow-hidden border border-blue-400/20 [transform-style:preserve-3d]">
            <img
              src="/assets/aistudio/Confident_Executive_at_Work_30578f56.webp"
              alt="M Abdullah Azam at modern workspace"
              className="w-full h-auto block transition-transform duration-500 ease-out"
            />

            {/* Dynamic 3D Specular Light Glare */}
            <motion.div
              aria-hidden="true"
              style={{ background: glareBackground }}
              className={`absolute inset-0 pointer-events-none transition-opacity duration-300 ${
                isHovered ? 'opacity-100' : 'opacity-40'
              }`}
            />

            {/* Subtle top bevel highlight */}
            <div
              aria-hidden="true"
              className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-cyan-300/70 to-transparent pointer-events-none"
            />

            {/* Subtle bottom gradient for badge legibility */}
            <div className="absolute inset-x-0 bottom-0 h-24 bg-gradient-to-t from-[#080d1a]/90 via-[#080d1a]/35 to-transparent pointer-events-none" />
          </div>

          {/* Floating 3D Foreground Studio Badge (lifted on Z-axis) */}
          <div className="absolute bottom-4 left-4 right-4 flex items-center justify-between gap-2 pointer-events-none [transform:translateZ(42px)]">
            <div className="flex items-center gap-2 bg-slate-900/90 backdrop-blur-md border border-cyan-400/40 px-3.5 py-2 rounded-xl shadow-[0_12px_30px_rgba(0,0,0,0.65)]">
              <Sparkles className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
              <span className="text-xs font-semibold text-white tracking-wide">
                Full-Stack &amp; Digital Studio
              </span>
            </div>
          </div>
        </div>
      </motion.div>
    </div>
  );
};
