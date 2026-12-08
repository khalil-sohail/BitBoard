"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

type ToastType = 'info' | 'warning' | 'error';

interface ToastMessage {
  id: string;
  message: string;
  type: ToastType;
}

interface ToastContextType {
  addToast: (message: string, type?: ToastType) => void;
}

const ToastContext = createContext<ToastContextType | undefined>(undefined);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const timersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const addToast = useCallback((message: string, type: ToastType = 'info') => {
    const id = `${type}:${message}`;
    if (timersRef.current.has(id)) return;
    setToasts((prev) => [...prev, { id, message, type }]);
    const timer = setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
      timersRef.current.delete(id);
    }, 3000);
    timersRef.current.set(id, timer);
  }, []);
  const value = useMemo(() => ({ addToast }), [addToast]);

  useEffect(() => () => {
    for (const timer of timersRef.current.values()) clearTimeout(timer);
    timersRef.current.clear();
  }, []);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="pointer-events-none fixed bottom-4 right-4 z-[90] flex max-w-[calc(100vw-2rem)] flex-col gap-2">
        {(['status', 'alert'] as const).map(role => (
          <div key={role} role={role} aria-atomic="false" aria-relevant="additions" className="contents">
            {toasts.filter(toast => (toast.type === 'error') === (role === 'alert')).map(toast => (
              <div
                key={toast.id}
                className={`px-4 py-3 rounded-md shadow-lg font-medium text-sm border animate-in slide-in-from-right-8 fade-in duration-300 motion-reduce:animate-none ${
                  toast.type === 'error'
                    ? 'bg-red-950 border-red-800 text-red-200'
                    : toast.type === 'warning'
                    ? 'bg-amber-950 border-amber-800 text-amber-200'
                    : 'bg-surface border-border text-foreground'
                }`}
              >
                {toast.message}
              </div>
            ))}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  const context = useContext(ToastContext);
  if (!context) {
    throw new Error('useToast must be used within a ToastProvider');
  }
  return context;
}
