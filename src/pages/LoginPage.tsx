import React, { useState, useEffect } from 'react';
import { Eye, EyeOff, AlertCircle } from 'lucide-react';
import { apiFetch } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';

export const LoginPage: React.FC = () => {
  const { login, setupAdmin, register } = useApp();
  const savedUsername = localStorage.getItem('ble_saved_username') || '';
  const shouldUseDevDefault = import.meta.env.DEV && (!savedUsername || savedUsername.toLowerCase() === 'admin');

  const [setupRequired, setSetupRequired] = useState(false);
  const [checkingSetup, setCheckingSetup] = useState(true);
  const [authMode, setAuthMode] = useState<'signin' | 'signup'>('signin');
  const [username, setUsername] = useState(() => (shouldUseDevDefault ? 'Admin' : savedUsername));
  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState(() => (shouldUseDevDefault ? 'admin@123' : ''));
  const [rememberMe, setRememberMe] = useState(() => localStorage.getItem('ble_remember_me') !== '0');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    apiFetch<{ setupRequired: boolean }>('/api/auth/setup-status')
      .then((res) => {
        if (!active) return;
        const needsSetup = Boolean(res.setupRequired);
        setSetupRequired(needsSetup);
        if (needsSetup) {
          setAuthMode('signup');
          setUsername('');
          setPassword('');
        }
      })
      .catch(() => {
        if (active) setSetupRequired(false);
      })
      .finally(() => {
        if (active) setCheckingSetup(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const isRegistrationFlow = authMode === 'signup';
  const isInitialAdminSetup = setupRequired && isRegistrationFlow;

  const fillDefaultLogin = () => {
    setError('');
    setUsername('Admin');
    setPassword('admin@123');
  };

  const switchAuthMode = (nextMode: 'signin' | 'signup') => {
    setAuthMode(nextMode);
    setError('');
    if (nextMode === 'signin') {
      const saved = localStorage.getItem('ble_saved_username') || '';
      if (import.meta.env.DEV && !setupRequired && (!saved || saved.toLowerCase() === 'admin')) {
        setUsername('Admin');
        setPassword('admin@123');
      } else {
        setUsername(saved);
        setPassword('');
      }
    } else {
      setUsername('');
      setPassword('');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (isRegistrationFlow) {
      if (!username.trim() || !email.trim() || !password) {
        setError('Username, email, and password are required.');
        return;
      }
      if (password.length < 8) {
        setError('Password must be at least 8 characters.');
        return;
      }
      setSubmitting(true);
      try {
        if (setupRequired) {
          await setupAdmin({
            username: username.trim(),
            email: email.trim(),
            full_name: fullName.trim() || 'System Administrator',
            password,
            rememberMe,
          });
        } else {
          await register({
            username: username.trim(),
            email: email.trim(),
            full_name: fullName.trim() || username.trim(),
            password,
            rememberMe,
          });
        }
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : setupRequired
            ? 'Unable to create administrator account.'
            : 'Unable to create account.'
        );
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (!username.trim() || !password) {
      setError('Username and password are required.');
      return;
    }
    setSubmitting(true);
    try {
      await login(username.trim(), password, rememberMe);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid username or password.');
    } finally {
      setSubmitting(false);
    }
  };

  const titleText = isInitialAdminSetup
    ? 'Create Administrator'
    : authMode === 'signup'
    ? 'Sign Up'
    : 'Login';

  return (
    <div className="min-h-screen bg-[var(--canvas-lavender)] text-slate-900 flex flex-col">
      <main className="flex-1 flex items-center justify-center px-4 py-10">
        <div className="app-panel w-full max-w-md border-t-4 border-t-[var(--brand-violet)] p-6 sm:p-9">
          <div className="flex items-center gap-3 mb-7">
            <div className="w-11 h-11 rounded-lg bg-[var(--brand-violet)] text-white flex items-center justify-center font-bold text-xs shrink-0">
              BLE
            </div>
            <div>
              <h1 className="font-display text-xl font-bold text-slate-950 leading-tight">
                {titleText}
              </h1>
              <p className="text-xs text-slate-500">
                BLE Analytics
              </p>
            </div>
          </div>

          {checkingSetup ? (
            <div className="py-8 text-center text-xs text-slate-500">
              Checking account status...
            </div>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-1 p-1 mb-5 bg-[#F4F6FA] border border-[#E1E6EF] rounded-xl">
                <button
                  type="button"
                  onClick={() => switchAuthMode('signin')}
                  className={`py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                    authMode === 'signin'
                      ? 'bg-white text-[#EA580C] shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Login
                </button>
                <button
                  type="button"
                  onClick={() => switchAuthMode('signup')}
                  className={`py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                    authMode === 'signup'
                      ? 'bg-white text-[#EA580C] shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {setupRequired ? 'Create Admin' : 'Sign Up'}
                </button>
              </div>

              <form
                onSubmit={handleSubmit}
                method="post"
                action={isRegistrationFlow ? '/api/auth/register' : '/api/auth/login'}
                autoComplete="on"
                className="space-y-4"
              >
                <div>
                  <label htmlFor="login-username" className="block text-xs font-medium text-slate-700 mb-1.5">
                    {isInitialAdminSetup ? 'Administrator Username' : isRegistrationFlow ? 'Username' : 'Username or Email'}
                  </label>
                  <input
                    id="login-username"
                    name="username"
                    type="text"
                    required
                    autoFocus={!username}
                    autoComplete="username"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder={isRegistrationFlow ? 'e.g. operator1' : 'Enter username or email'}
                    className="w-full text-sm bg-white border border-slate-200 text-slate-900 placeholder:text-slate-400 rounded-xl px-3 py-2 focus:outline-none focus:ring-2 focus:ring-[#EA580C]"
                  />
                </div>

                {isRegistrationFlow && (
                  <>
                    <div>
                      <label htmlFor="setup-email" className="block text-xs font-medium text-slate-700 mb-1.5">
                        {isInitialAdminSetup ? 'Administrator Email' : 'Email'}
                      </label>
                      <input
                        id="setup-email"
                        name="email"
                        type="email"
                        required
                        autoComplete="email"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="user@company.com"
                        className="w-full text-sm bg-white border border-slate-200 text-slate-900 placeholder:text-slate-400 rounded-xl px-3 py-2 focus:outline-none focus:ring-2 focus:ring-[#EA580C]"
                      />
                    </div>
                    <div>
                      <label htmlFor="setup-fullname" className="block text-xs font-medium text-slate-700 mb-1.5">
                        Full Name
                      </label>
                      <input
                        id="setup-fullname"
                        name="name"
                        type="text"
                        autoComplete="name"
                        value={fullName}
                        onChange={(e) => setFullName(e.target.value)}
                        placeholder={isInitialAdminSetup ? 'System Administrator' : 'Full Name'}
                        className="w-full text-sm bg-white border border-slate-200 text-slate-900 placeholder:text-slate-400 rounded-xl px-3 py-2 focus:outline-none focus:ring-2 focus:ring-[#EA580C]"
                      />
                    </div>
                  </>
                )}

                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label htmlFor="login-password" className="block text-xs font-medium text-slate-700">
                      Password
                    </label>
                    {import.meta.env.DEV && !setupRequired && !isRegistrationFlow && (username !== 'Admin' || password !== 'admin@123') && (
                      <button
                        type="button"
                        onClick={fillDefaultLogin}
                        className="text-xs font-medium text-[#EA580C] hover:underline"
                      >
                        Use default login
                      </button>
                    )}
                  </div>
                  <div className="relative">
                    <input
                      id="login-password"
                      name="password"
                      type={showPassword ? 'text' : 'password'}
                      required
                      autoComplete={isRegistrationFlow ? 'new-password' : 'current-password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder={isRegistrationFlow ? 'At least 8 characters' : '••••••••'}
                      className="w-full text-sm bg-white border border-slate-200 text-slate-900 placeholder:text-slate-400 rounded-xl pl-3 pr-9 py-2 focus:outline-none focus:ring-2 focus:ring-[#EA580C]"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((s) => !s)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <label className="flex items-center gap-2 text-xs text-slate-600 select-none cursor-pointer">
                  <input
                    type="checkbox"
                    checked={rememberMe}
                    onChange={(e) => setRememberMe(e.target.checked)}
                    className="w-3.5 h-3.5 rounded border-slate-300 text-[#EA580C] focus:ring-[#EA580C]"
                  />
                  <span>Remember me & keep signed in for 30 days</span>
                </label>

                {error && (
                  <div className="p-2.5 rounded-xl border border-red-200 bg-red-50 text-xs text-red-700 flex items-center gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>{error}</span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full py-2.5 px-4 text-sm font-semibold text-white bg-[#EA580C] hover:bg-[#C2410C] disabled:opacity-60 rounded-xl transition-colors whitespace-nowrap"
                >
                  {submitting
                    ? isInitialAdminSetup
                      ? 'Creating Administrator...'
                      : authMode === 'signup'
                      ? 'Creating Account...'
                      : 'Logging in...'
                    : isInitialAdminSetup
                    ? 'Create Administrator & Login'
                    : authMode === 'signup'
                    ? 'Sign Up'
                    : 'Login'}
                </button>
              </form>

              <div className="mt-4 pt-4 border-t border-[#E1E6EF] flex items-center justify-between gap-2 text-xs">
                <span className="text-slate-500">
                  {authMode === 'signin'
                    ? setupRequired
                      ? 'Need to set up an admin?'
                      : 'Need an account?'
                    : 'Already have an account?'}
                </span>
                <button
                  type="button"
                  onClick={() => switchAuthMode(authMode === 'signin' ? 'signup' : 'signin')}
                  className="px-3 py-1.5 font-semibold text-[#EA580C] border border-[#FED7AA] rounded-xl hover:bg-[#FFF1E6] transition-colors whitespace-nowrap"
                >
                  {authMode === 'signin' ? (setupRequired ? 'Create Admin' : 'Sign Up') : 'Login'}
                </button>
              </div>
            </>
          )}
        </div>
      </main>
    </div>
  );
};
