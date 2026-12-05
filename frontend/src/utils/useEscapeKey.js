import { useEffect } from 'react';

export function useEscapeKey(isOpen, onClose, disabled = false) {
  useEffect(() => {
    if (!isOpen || !onClose || disabled) return;
    const handleKey = (e) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isOpen, onClose, disabled]);
}
