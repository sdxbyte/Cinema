import React, { useState } from 'react';
import { Lock, UserPlus, X } from 'lucide-react';
import type { UserProfile } from '../../packages/shared/src/types.ts';
import { cinemaApi, getApiBaseUrl, isNativeApp, setApiBaseUrl, setAuthToken } from '../lib/api.ts';

interface AuthGateProps {
  isOpen: boolean;
  onClose: () => void;
  onAuthenticated: (profile: UserProfile) => void;
}

export const AuthGate: React.FC<AuthGateProps> = ({ isOpen, onClose, onAuthenticated }) => {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [identifier, setIdentifier] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nativeApp = isNativeApp();
  const [serverUrl, setServerUrl] = useState(() => getApiBaseUrl());

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      if (mode === 'register') {
        const res = await cinemaApi.register({
          username: identifier.trim(),
          email: email.trim() || undefined,
          password,
        });
        setAuthToken(res.token);
        onAuthenticated(res.profile);
        onClose();
      } else {
        const res = await cinemaApi.login({
          email: identifier.trim(),
          password,
        });
        setAuthToken(res.token);
        onAuthenticated(res.profile);
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sign in.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={mode === 'login' ? 'Sign in to CINEMA' : 'Create CINEMA account'}
      className="fixed inset-0 z-50 overflow-y-auto bg-black/80 backdrop-blur-sm p-4 flex items-center justify-center"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="relative w-full max-w-md rounded-2xl border border-white/10 bg-[#111319] p-7 shadow-2xl">
        <button
          type="button"
          onClick={onClose}
          aria-label="Close sign in dialog"
          className="absolute top-4 right-4 flex h-9 w-9 items-center justify-center rounded-full bg-white/5 text-zinc-400 hover:bg-white/10 hover:text-white transition-colors"
        >
          <X className="h-4 w-4" />
        </button>

        <div className="flex items-center gap-2 text-rose-500 mb-2">
          {mode === 'login' ? <Lock className="h-4 w-4" aria-hidden="true" /> : <UserPlus className="h-4 w-4" aria-hidden="true" />}
          <span className="text-xs font-medium tracking-wide text-zinc-300">
            {mode === 'login' ? 'Optional Account' : 'Save & Share'}
          </span>
        </div>

        <h2 className="font-display text-2xl font-semibold tracking-tight text-white">
          {mode === 'login' ? 'Sign in to CINEMA' : 'Create your account'}
        </h2>
        <p className="mt-1.5 text-xs text-zinc-400 leading-relaxed">
          Optional sign in to sync watch progress across devices and share title recommendations.
        </p>

        <div
          role="tablist"
          aria-label="Account mode"
          className="mt-5 flex items-center gap-1 rounded-lg bg-black/40 p-1 border border-white/[0.06]"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'login'}
            onClick={() => {
              setMode('login');
              setError(null);
            }}
            className={`flex-1 rounded-md px-3 py-2 text-xs font-medium transition-colors whitespace-nowrap ${
              mode === 'login' ? 'bg-white/12 text-white' : 'text-zinc-400 hover:text-white'
            }`}
          >
            Sign In
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'register'}
            onClick={() => {
              setMode('register');
              setError(null);
            }}
            className={`flex-1 rounded-md px-3 py-2 text-xs font-medium transition-colors whitespace-nowrap ${
              mode === 'register' ? 'bg-white/12 text-white' : 'text-zinc-400 hover:text-white'
            }`}
          >
            Create Account
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-5 space-y-4">
          <div>
            <label htmlFor="auth-identifier" className="block text-xs font-medium text-zinc-300 mb-1.5">
              {mode === 'login' ? 'Username or Email' : 'Username'}
            </label>
            <input
              id="auth-identifier"
              type="text"
              required
              minLength={2}
              autoComplete="username"
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value)}
              placeholder={mode === 'login' ? 'Enter username or email' : 'Choose a username'}
              className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3.5 py-2.5 text-sm text-white placeholder:text-zinc-600 focus:border-rose-500 focus:outline-none"
            />
          </div>

          {mode === 'register' && (
            <div>
              <label htmlFor="auth-email" className="block text-xs font-medium text-zinc-300 mb-1.5">
                Email (optional)
              </label>
              <input
                id="auth-email"
                type="email"
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3.5 py-2.5 text-sm text-white placeholder:text-zinc-600 focus:border-rose-500 focus:outline-none"
              />
            </div>
          )}

          <div>
            <label htmlFor="auth-password" className="block text-xs font-medium text-zinc-300 mb-1.5">
              Password
            </label>
            <input
              id="auth-password"
              type="password"
              required
              minLength={mode === 'login' ? 1 : 6}
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={mode === 'login' ? 'Enter password' : 'Minimum 6 characters'}
              className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3.5 py-2.5 text-sm text-white placeholder:text-zinc-600 focus:border-rose-500 focus:outline-none"
            />
          </div>

          {nativeApp && (
            <div>
              <label htmlFor="server-url-input" className="block text-xs font-medium text-zinc-400 mb-1.5">
                Sync Server URL (optional)
              </label>
              <input
                id="server-url-input"
                type="url"
                value={serverUrl}
                onChange={(e) => {
                  setServerUrl(e.target.value);
                  setApiBaseUrl(e.target.value);
                }}
                placeholder="https://your-cinema-app.vercel.app"
                className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3.5 py-2 text-xs text-zinc-200 placeholder:text-zinc-600 focus:border-rose-500 focus:outline-none font-mono"
              />
            </div>
          )}

          {error && (
            <div role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-lg bg-rose-600 py-2.5 px-4 text-sm font-semibold text-white hover:bg-rose-500 disabled:opacity-50 transition-colors"
          >
            {submitting ? 'Please wait...' : mode === 'login' ? 'Sign In' : 'Create Account'}
          </button>

          <button
            type="button"
            onClick={onClose}
            className="w-full rounded-lg border border-white/10 bg-transparent py-2 text-xs font-medium text-zinc-400 hover:text-white transition-colors"
          >
            Continue watching without signing in
          </button>
        </form>
      </div>
    </div>
  );
};
