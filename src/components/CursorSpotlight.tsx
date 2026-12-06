import React, { useEffect, useState } from 'react';
import { motion, useMotionValue, useSpring } from 'motion/react';

export const CursorSpotlight: React.FC = () => {
  const [isVisible, setIsVisible] = useState(false);

  const cursorX = useMotionValue(-300);
  const cursorY = useMotionValue(-300);

  // Tighter spring for the core 3D specular light directly under the cursor
  const coreX = useSpring(cursorX, { stiffness: 360, damping: 28, mass: 0.35 });
  const coreY = useSpring(cursorY, { stiffness: 360, damping: 28, mass: 0.35 });

  // Softer trailing spring for the wider ambient 3D depth glow
  const auraX = useSpring(cursorX, { stiffness: 130, damping: 24, mass: 0.7 });
  const auraY = useSpring(cursorY, { stiffness: 130, damping: 24, mass: 0.7 });

  useEffect(() => {
    const handlePointerMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      cursorX.set(e.clientX);
      cursorY.set(e.clientY);
      setIsVisible(true);
    };

    const handleMouseLeave = () => {
      setIsVisible(false);
    };

    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    document.documentElement.addEventListener('mouseleave', handleMouseLeave);

    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      document.documentElement.removeEventListener('mouseleave', handleMouseLeave);
    };
  }, [cursorX, cursorY]);

  return (
    <div
      aria-hidden="true"
      className={`fixed inset-0 pointer-events-none overflow-hidden transition-opacity duration-300 ${
        isVisible ? 'opacity-100' : 'opacity-0'
      }`}
    >
      {/* Background Ambient 3D Depth Glow (lights up the grid behind sections) */}
      <motion.div
        style={{ x: auraX, y: auraY }}
        className="fixed top-0 left-0 -translate-x-1/2 -translate-y-1/2 w-[520px] h-[520px] rounded-full z-[1] pointer-events-none bg-[radial-gradient(circle,rgba(34,211,238,0.16)_0%,rgba(59,130,246,0.10)_35%,rgba(99,102,241,0.04)_60%,transparent_75%)] blur-2xl"
      />

      {/* Foreground 3D Specular Sheen + Soft Halo directly under cursor */}
      <motion.div
        style={{ x: coreX, y: coreY }}
        className="fixed top-0 left-0 -translate-x-1/2 -translate-y-1/2 w-[220px] h-[220px] rounded-full z-[35] pointer-events-none mix-blend-screen bg-[radial-gradient(circle,rgba(103,232,249,0.22)_0%,rgba(56,189,248,0.10)_36%,transparent_72%)]"
      />

      {/* Crisp Subtle Core Light Orb under cursor */}
      <motion.div
        style={{ x: coreX, y: coreY }}
        className="fixed top-0 left-0 -translate-x-1/2 -translate-y-1/2 w-10 h-10 rounded-full z-[35] pointer-events-none mix-blend-screen border border-cyan-300/25 bg-[radial-gradient(circle,rgba(165,243,252,0.28)_0%,rgba(56,189,248,0.08)_60%,transparent_100%)] shadow-[0_0_24px_rgba(34,211,238,0.28)]"
      />
    </div>
  );
};
