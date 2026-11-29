import React, { useEffect, useState } from 'react';
import { KeyRound, Lock, ShieldCheck, Ticket } from 'lucide-react';
import type { UserProfile } from '../../packages/shared/src/types.ts';
import { cinemaApi, getApiBaseUrl, isNativeApp, setApiBaseUrl, setAuthToken } from '../lib/api.ts';

interface AuthGateProps {
  onAuthenticated: (profile: UserProfile) => void;
}

export const AuthGate: React.FC<AuthGateProps> = ({ onAuthenticated }) => {
  const [mode, setMode] = useState<'login' | 'invite' | 'bootstrap'>('login');
  const [adminInitialized, setAdminInitialized] = useState<boolean>(true);
  const [bootstrapSecretRequired, setBootstrapSecretRequired] = useState<boolean>(false);
  const [loadingStatus, setLoadingStatus] = useState<boolean>(true);

  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [inviteToken, setInviteToken] = useState('');
  const [bootstrapSecret, setBootstrapSecret] = useState('');
  const [inviteStatus, setInviteStatus] = useState<{ valid: boolean; message: string } | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nativeApp = isNativeApp();
  const [serverUrl, setServerUrl] = useState(() => getApiBaseUrl());

  useEffect(() => {
    let active = true;
    cinemaApi
      .getBootstrapStatus()
      .then((res) => {
        if (!active) return;
        setAdminInitialized(res.adminInitialized);
        setBootstrapSecretRequired(res.bootstrapSecretRequired);
        if (!res.adminInitialized) {
          setMode('bootstrap');
        }
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoadingStatus(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleValidateInvite = async () => {
    setError(null);
    setInviteStatus(null);
    if (!inviteToken.trim()) return;
    try {
      const res = await cinemaApi.validateInvitation(inviteToken.trim());
      if (res.valid) {
        setInviteStatus({
          valid: true,
          message: `Invitation verified (${res.role || 'member'} access).`,
        });
      }
    } catch (err) {
      setInviteStatus({
        valid: false,
        message: err instanceof Error ? err.message : 'Invitation could not be verified.',
      });
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      if (mode === 'bootstrap') {
        const res = await cinemaApi.bootstrapAdmin({
          email,
          displayName,
          password,
          bootstrapSecret: bootstrapSecretRequired ? bootstrapSecret : undefined,
        });
        setAuthToken(res.token);
        onAuthenticated(res.profile);
      } else if (mode === 'invite') {
        const res = await cinemaApi.redeemInvitation({
          token: inviteToken.trim(),
          email,
          displayName,
          password,
        });
        setAuthToken(res.token);
        onAuthenticated(res.profile);
      } else {
        const res = await cinemaApi.login({ email, password });
        setAuthToken(res.token);
        onAuthenticated(res.profile);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#08090c] text-[#f4f4f6] flex flex-col justify-between px-6 py-10">
      <header className="mx-auto w-full max-w-5xl flex items-center justify-between">
        <span className="font-display text-xl font-bold tracking-tight text-white">CINEMA</span>
        <span className="text-xs text-zinc-400">Private Invitation-Only Archive</span>
      </header>

      <main className="mx-auto w-full max-w-md my-auto py-12">
        <div className="rounded-2xl border border-white/10 bg-[#111319] p-8 shadow-2xl">
          <div className="flex items-center gap-2.5 text-rose-500 mb-3">
            {mode === 'bootstrap' ? (
              <ShieldCheck className="h-5 w-5" aria-hidden="true" />
            ) : mode === 'invite' ? (
              <Ticket className="h-5 w-5" aria-hidden="true" />
            ) : (
              <Lock className="h-5 w-5" aria-hidden="true" />
            )}
            <span className="text-xs font-medium tracking-wide text-zinc-300">
              {mode === 'bootstrap'
                ? 'Initial Administrator Setup'
                : mode === 'invite'
                  ? 'Invitation Redemption'
                  : 'Member Sign In'}
            </span>
          </div>

          <h1 className="font-display text-2xl font-semibold tracking-tight text-white">
            {mode === 'bootstrap'
              ? 'Claim administrator access'
              : mode === 'invite'
                ? 'Activate your invitation'
                : 'Sign in to CINEMA'}
          </h1>
          <p className="mt-2 text-sm text-zinc-400 leading-relaxed">
            {mode === 'bootstrap'
              ? 'No administrator account exists yet. Create the primary administrator credential to unlock catalogue and invitation management.'
              : mode === 'invite'
                ? 'Enter the invitation token issued by your administrator to create your private account.'
                : 'Public registration is disabled. Sign in with your invited credentials.'}
          </p>

          {loadingStatus ? (
            <div className="mt-6 h-10 rounded-lg bg-white/5 animate-pulse" />
          ) : (
            <div role="tablist" aria-label="Authentication mode" className="mt-6 flex items-center gap-1 rounded-lg bg-black/40 p-1 border border-white/[0.06]">
              {!adminInitialized && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'bootstrap'}
                  onClick={() => {
                    setMode('bootstrap');
                    setError(null);
                  }}
                  className={`flex-1 rounded-md px-3 py-2 text-xs font-medium transition-colors whitespace-nowrap ${
                    mode === 'bootstrap' ? 'bg-rose-600 text-white' : 'text-zinc-400 hover:text-white'
                  }`}
                >
                  Admin Setup
                </button>
              )}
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
                aria-selected={mode === 'invite'}
                onClick={() => {
                  setMode('invite');
                  setError(null);
                }}
                className={`flex-1 rounded-md px-3 py-2 text-xs font-medium transition-colors whitespace-nowrap ${
                  mode === 'invite' ? 'bg-white/12 text-white' : 'text-zinc-400 hover:text-white'
                }`}
              >
                Redeem Invite
              </button>
            </div>
          )}

          <form onSubmit={handleSubmit} className="mt-6 space-y-4">
            {mode === 'invite' && (
              <div>
                <label htmlFor="invite-token" className="block text-xs font-medium text-zinc-300 mb-1.5">
                  Invitation Token
                </label>
                <div className="flex gap-2">
                  <input
                    id="invite-token"
                    type="text"
                    required
                    value={inviteToken}
                    onChange={(e) => setInviteToken(e.target.value)}
                    placeholder="cin_..."
                    className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3.5 py-2.5 text-sm text-white placeholder:text-zinc-600 focus:border-rose-500 focus:outline-none font-mono"
                  />
                  <button
                    type="button"
                    onClick={handleValidateInvite}
                    className="rounded-lg border border-white/15 bg-white/5 px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-white/10 whitespace-nowrap shrink-0"
                  >
                    Verify
                  </button>
                </div>
                {inviteStatus && (
                  <p className={`mt-1.5 text-xs ${inviteStatus.valid ? 'text-emerald-400' : 'text-rose-400'}`}>
                    {inviteStatus.message}
                  </p>
                )}
              </div>
            )}

            {(mode === 'bootstrap' || mode === 'invite') && (
              <div>
                <label htmlFor="display-name" className="block text-xs font-medium text-zinc-300 mb-1.5">
                  Display Name
                </label>
                <input
                  id="display-name"
                  type="text"
                  required
                  minLength={2}
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Alex Mercer"
                  className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3.5 py-2.5 text-sm text-white placeholder:text-zinc-600 focus:border-rose-500 focus:outline-none"
                />
              </div>
            )}

            <div>
              <label htmlFor="email-input" className="block text-xs font-medium text-zinc-300 mb-1.5">
                {mode === 'login' ? 'Username or Email' : 'Email Address'}
              </label>
              <input
                id="email-input"
                type={mode === 'login' ? 'text' : 'email'}
                required
                autoComplete={mode === 'login' ? 'username' : 'email'}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder={mode === 'login' ? 'username or member@domain.example' : 'member@domain.example'}
                className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3.5 py-2.5 text-sm text-white placeholder:text-zinc-600 focus:border-rose-500 focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor="password-input" className="block text-xs font-medium text-zinc-300 mb-1.5">
                Password
              </label>
              <input
                id="password-input"
                type="password"
                required
                minLength={mode === 'login' ? 1 : 8}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={mode === 'login' ? 'Enter password' : 'Minimum 8 characters'}
                className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3.5 py-2.5 text-sm text-white placeholder:text-zinc-600 focus:border-rose-500 focus:outline-none"
              />
            </div>

            {mode === 'bootstrap' && bootstrapSecretRequired && (
              <div>
                <label htmlFor="bootstrap-secret" className="block text-xs font-medium text-zinc-300 mb-1.5">
                  Admin Bootstrap Secret
                </label>
                <div className="relative">
                  <KeyRound className="absolute left-3 top-3 h-4 w-4 text-zinc-500" aria-hidden="true" />
                  <input
                    id="bootstrap-secret"
                    type="password"
                    required
                    value={bootstrapSecret}
                    onChange={(e) => setBootstrapSecret(e.target.value)}
                    placeholder="Configured ADMIN_BOOTSTRAP_SECRET"
                    className="w-full rounded-lg border border-white/10 bg-[#08090c] pl-9 pr-3.5 py-2.5 text-sm text-white placeholder:text-zinc-600 focus:border-rose-500 focus:outline-none"
                  />
                </div>
              </div>
            )}

            {error && (
              <div role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
                {error}
              </div>
            )}

            {nativeApp && (
              <div>
                <label htmlFor="server-url-input" className="block text-xs font-medium text-zinc-400 mb-1.5">
                  CINEMA Server URL
                </label>
                <input
                  id="server-url-input"
                  type="url"
                  value={serverUrl}
                  onChange={(e) => {
                    setServerUrl(e.target.value);
                    setApiBaseUrl(e.target.value);
                  }}
                  placeholder="https://your-cinema-server.example"
                  className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3.5 py-2 text-xs text-zinc-200 placeholder:text-zinc-600 focus:border-rose-500 focus:outline-none font-mono"
                />
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full rounded-lg bg-rose-600 py-2.5 px-4 text-sm font-semibold text-white hover:bg-rose-500 disabled:opacity-50 transition-colors"
            >
              {submitting
                ? 'Processing...'
                : mode === 'bootstrap'
                  ? 'Initialize Administrator'
                  : mode === 'invite'
                    ? 'Create Private Account'
                    : 'Sign In'}
            </button>
          </form>
        </div>
      </main>

      <footer className="mx-auto w-full max-w-5xl text-center text-xs text-zinc-500">
        CINEMA Private Media Platform · Encrypted Sessions · Zero Ads
      </footer>
    </div>
  );
};
