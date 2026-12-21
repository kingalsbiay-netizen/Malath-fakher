'use client';

type Toast = { id: number; message: string; type: 'ok' | 'err' | 'info' };
let seq = 0;
const listeners = new Set<(t: Toast[]) => void>();
let toasts: Toast[] = [];

function emit() {
  listeners.forEach((l) => l([...toasts]));
}

export function toast(message: string, type: Toast['type'] = 'info') {
  const t: Toast = { id: ++seq, message, type };
  toasts = [...toasts, t];
  emit();
  setTimeout(() => {
    toasts = toasts.filter((x) => x.id !== t.id);
    emit();
  }, 3800);
}

import { useEffect, useState } from 'react';

export function Toaster() {
  const [items, setItems] = useState<Toast[]>([]);
  useEffect(() => {
    listeners.add(setItems);
    return () => {
      listeners.delete(setItems);
    };
  }, []);
  return (
    <div className="fixed bottom-4 left-1/2 z-[100] -translate-x-1/2 space-y-2">
      {items.map((t) => (
        <div
          key={t.id}
          className={`rounded-xl px-4 py-2.5 text-sm font-medium shadow-lg backdrop-blur ${
            t.type === 'ok'
              ? 'bg-teal-700/95 text-white'
              : t.type === 'err'
                ? 'bg-rose-700/95 text-white'
                : 'bg-slate-800/95 text-white'
          }`}
        >
          {t.message}
        </div>
      ))}
    </div>
  );
}
