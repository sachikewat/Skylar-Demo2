import React, { useEffect, useState } from 'react';
import { AlertCircle, Eye, EyeOff } from 'lucide-react';
import { apiFetch } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';

const field = 'min-h-11 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 focus:outline-2 focus:outline-offset-2 focus:outline-violet-700';
const label = 'mb-1.5 block text-sm font-medium text-slate-800';

export const LoginPage: React.FC = () => {
  const { login, setupAdmin, register } = useApp();
  const [setupRequired, setSetupRequired] = useState(false);
  const [checking, setChecking] = useState(true);
  const [creating, setCreating] = useState(false);
  const [username, setUsername] = useState(() => localStorage.getItem('ble_saved_username') || '');
  const [password, setPassword] = useState('');
  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState('');
  const [rememberMe, setRememberMe] = useState(() => localStorage.getItem('ble_remember_me') === '1');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const initialSetup = setupRequired && creating;
  const title = initialSetup ? 'Set up your administrator' : creating ? 'Create an account' : 'Sign in';
  const submitLabel = creating ? initialSetup ? 'Create administrator' : 'Create account' : 'Sign in';

  useEffect(() => {
    let active = true;
    void apiFetch<{ setupRequired: boolean }>('/api/auth/setup-status').then(({ setupRequired: required }) => {
      if (!active || !required) return;
      setSetupRequired(true);
      setCreating(true);
      setUsername('');
    }).catch(() => {
      // Keep sign-in available when the setup check is temporarily unreachable.
    }).finally(() => {
      if (active) setChecking(false);
    });
    return () => { active = false; };
  }, []);

  const switchForm = () => {
    setUsername(creating ? localStorage.getItem('ble_saved_username') || '' : '');
    setPassword('');
    setShowPassword(false);
    setError('');
    setCreating(!creating);
  };

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    setError('');
    const account = username.trim();
    if (!account || !password || (creating && !email.trim())) {
      setError(creating ? 'Enter a username, email, and password.' : 'Enter your username or email and password.');
      return;
    }
    setSubmitting(true);
    try {
      if (!creating) {
        await login(account, password, rememberMe);
      } else {
        const createAccount = initialSetup ? setupAdmin : register;
        await createAccount({ username: account, email: email.trim(), full_name: fullName.trim() || account, password, rememberMe });
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : creating ? 'Unable to create the account.' : 'Unable to sign in.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-50 px-4 py-8 text-slate-950">
      <section className="w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8" aria-labelledby="sign-in-title">
        <div className="mb-5 flex items-center gap-2.5">
          <span className="grid size-9 place-items-center rounded-lg bg-[#141b2e] text-xs font-bold text-white" aria-hidden="true">BLE</span>
          <span className="text-sm font-semibold text-slate-700">BLE Analytics</span>
        </div>
        {checking ? <p role="status" className="text-sm text-slate-600">Checking account status…</p> : <>
          <h1 id="sign-in-title" className="mb-5 text-2xl font-bold tracking-tight">{title}</h1>
          {initialSetup && <p className="mb-4 text-sm text-slate-600">Create the first administrator once for this installation.</p>}
          <form method="post" action={initialSetup ? '/api/auth/setup' : creating ? '/api/auth/register' : '/api/auth/login'} onSubmit={submit} className="space-y-4">
            <div>
              <label htmlFor="login-username" className={label}>{creating ? 'Username' : 'Username or email'}</label>
              <input id="login-username" name="username" required autoComplete="username" autoCapitalize="none" spellCheck={false}
                value={username} onChange={event => setUsername(event.target.value)} className={field} />
            </div>
            {creating && <>
              <div>
                <label htmlFor="login-email" className={label}>Email</label>
                <input id="login-email" name="email" required type="email" autoComplete="email" value={email}
                  onChange={event => setEmail(event.target.value)} className={field} />
              </div>
              <div>
                <label htmlFor="login-name" className={label}>Name <span className="font-normal text-slate-500">(optional)</span></label>
                <input id="login-name" name="full_name" autoComplete="name" value={fullName}
                  onChange={event => setFullName(event.target.value)} className={field} />
              </div>
            </>}
            <div>
              <label htmlFor="login-password" className={label}>Password</label>
              <div className="relative">
                <input key={creating ? 'new' : 'current'} id="login-password" name="password" required
                  type={showPassword ? 'text' : 'password'} minLength={creating ? 8 : undefined}
                  autoComplete={creating ? 'new-password' : 'current-password'} value={password}
                  onChange={event => setPassword(event.target.value)} className={field + ' pr-12'} />
                <button type="button" aria-label={showPassword ? 'Hide password' : 'Show password'}
                  className="absolute inset-y-1 right-1 flex w-10 items-center justify-center rounded-md text-slate-600 hover:bg-slate-100"
                  onClick={() => setShowPassword(!showPassword)}>{showPassword ? <EyeOff size={17} /> : <Eye size={17} />}</button>
              </div>
            </div>
            <label className="flex min-h-8 items-center gap-2.5 text-sm text-slate-700">
              <input type="checkbox" checked={rememberMe} onChange={event => setRememberMe(event.target.checked)} className="size-4 accent-violet-700" />
              Keep me signed in on this browser
            </label>
            {error && <p role="alert" className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">
              <AlertCircle size={17} className="mt-0.5 shrink-0" aria-hidden="true" />{error}
            </p>}
            <button type="submit" disabled={submitting} className="min-h-11 w-full rounded-lg bg-violet-700 px-3 font-semibold text-white hover:bg-violet-800 disabled:opacity-60">
              {submitting ? 'Please wait…' : submitLabel}
            </button>
          </form>
          <div className="mt-5 border-t border-slate-200 pt-4 text-sm text-slate-600">
            {creating ? 'Already have an account?' : setupRequired ? 'Setting up this installation?' : 'Need an account?'}{' '}
            <button type="button" disabled={submitting} onClick={switchForm} className="rounded font-semibold text-violet-800 hover:underline">
              {creating ? 'Sign in' : setupRequired ? 'Create administrator' : 'Create account'}
            </button>
          </div>
        </>}
      </section>
    </main>
  );
};
