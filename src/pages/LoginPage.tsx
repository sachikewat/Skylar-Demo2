import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, ArrowRight, Eye, EyeOff, Pause, Play, Radio } from 'lucide-react';
import { apiFetch, resolveAppUrl } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';

const field = 'min-h-11 w-full rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm text-neutral-950 hover:border-[#33A7D2] motion-safe:transition-colors focus:outline-2 focus:outline-offset-2 focus:outline-[#0D597C]';
const label = 'mb-1.5 block text-sm font-medium text-neutral-800';

type FilmPoint = [number, number];
const filmSize = { width: 960, height: 620 };
const warehouseRoute: FilmPoint[] = [[65, 392], [302, 392], [474, 392], [640, 392], [640, 291], [65, 291]];

function paintWarehouse(context: CanvasRenderingContext2D, time: number) {
  const { width, height } = filmSize;
  const warm = context.createRadialGradient(350, 375, 20, 350, 375, 570);
  warm.addColorStop(0, '#292929');
  warm.addColorStop(0.58, '#151515');
  warm.addColorStop(1, '#080808');
  context.fillStyle = warm;
  context.fillRect(0, 0, width, height);

  const point = (x: number, y: number, z = 0): FilmPoint => [261 + x * 0.78 - y * 0.44, 143 + x * 0.22 + y * 0.48 - z];
  const shape = (vertices: FilmPoint[], fill: string, stroke?: string, weight = 1) => {
    context.beginPath();
    vertices.forEach(([x, y], index) => index ? context.lineTo(x, y) : context.moveTo(x, y));
    context.closePath();
    context.fillStyle = fill;
    context.fill();
    if (stroke) {
      context.lineWidth = weight;
      context.strokeStyle = stroke;
      context.stroke();
    }
  };
  const trace = (vertices: FilmPoint[], color: string, weight = 1) => {
    context.beginPath();
    vertices.forEach(([x, y], index) => index ? context.lineTo(x, y) : context.moveTo(x, y));
    context.lineWidth = weight;
    context.strokeStyle = color;
    context.stroke();
  };
  const cuboid = (x: number, y: number, z: number, w: number, d: number, h: number, shades: [string, string, string], stroke?: string) => {
    const a = point(x, y, z + h), b = point(x + w, y, z + h);
    const c = point(x + w, y + d, z + h), e = point(x, y + d, z + h);
    shape([e, c, point(x + w, y + d, z), point(x, y + d, z)], shades[1], stroke);
    shape([b, c, point(x + w, y + d, z), point(x + w, y, z)], shades[2], stroke);
    shape([a, b, c, e], shades[0], stroke);
  };
  const zones = [
    { x: 14, w: 156, label: 'RECEIVING', color: '#e6e6e6' },
    { x: 182, w: 333, label: 'STORAGE', color: '#f5f5f5' },
    { x: 527, w: 165, label: 'DISPATCH', color: '#33a7d2' },
  ];

  cuboid(0, 0, -14, 706, 474, 14, ['#1c1c1c', '#111111', '#161616'], '#595959');
  zones.forEach(({ x, w, color, label }) => {
    shape([point(x, 12), point(x + w, 12), point(x + w, 458), point(x, 458)], color + '10', color + '62');
    const [tx, ty] = point(x + w / 2, 486);
    context.textAlign = 'center';
    context.font = '600 12px system-ui';
    context.fillStyle = color;
    context.fillText(label, tx, ty);
  });
  for (let x = 36; x < 706; x += 36) trace([point(x, 12), point(x, 458)], '#ffffff24');
  for (let y = 36; y < 458; y += 36) trace([point(14, y), point(692, y)], '#ffffff24');
  trace([point(0, 0, 45), point(706, 0, 45), point(706, 0), point(0, 0)], '#ffffff54', 2);
  for (let x = 0; x <= 706; x += 70) trace([point(x, 0), point(x, 0, 45)], '#ffffff37');

  const route = warehouseRoute.map(([x, y]) => point(x, y, 1));
  context.setLineDash([5, 7]);
  trace([...route, route[0]], '#33a7d2a0', 2);
  context.setLineDash([]);

  const rack = (x: number, y: number) => {
    for (const z of [5, 35, 65]) {
      cuboid(x, y, z, 93, 43, 2, ['#c3c3c3', '#666666', '#454545']);
      for (let slot = 0; slot < 3; slot += 1) {
        const colors: [string, string, string] = slot === 1 ? ['#7cc5e3', '#3488ac', '#0d597c'] : ['#dedede', '#858585', '#4c4c4c'];
        cuboid(x + 6 + slot * 28, y + 5, z + 2, 21, 30, 20, colors, '#232323');
      }
    }
    for (const [dx, dy] of [[0, 0], [93, 0], [0, 43], [93, 43]]) {
      trace([point(x + dx, y + dy), point(x + dx, y + dy, 91)], '#e8e8e8', 2);
    }
  };
  for (const y of [53, 133, 213]) {
    for (const x of [201, 309, 417]) rack(x, y);
    if (y !== 133) {
      cuboid(50, y, 0, 48, 42, 24, ['#bfbfbf', '#777777', '#424242'], '#ffffff43');
      cuboid(569, y + 7, 0, 55, 42, 13, ['#cfcfcf', '#737373', '#454545'], '#ffffff4d');
    }
  }

  const length = warehouseRoute.map(([x, y], index) => {
    const next = warehouseRoute[(index + 1) % warehouseRoute.length];
    return Math.hypot(next[0] - x, next[1] - y);
  });
  const total = length.reduce((sum, segment) => sum + segment, 0);
  const positionAt = (progress: number): FilmPoint => {
    let distance = (progress % 1) * total;
    for (let i = 0; i < length.length; i += 1) {
      if (distance <= length[i]) {
        const [x, y] = warehouseRoute[i];
        const [nextX, nextY] = warehouseRoute[(i + 1) % length.length];
        return [x + (nextX - x) * distance / length[i], y + (nextY - y) * distance / length[i]];
      }
      distance -= length[i];
    }
    return warehouseRoute[0];
  };
  const carts = [positionAt(time / 22000 + 0.16), positionAt(time / 22000 + 0.61)].sort((a, b) => a[1] - b[1]);
  carts.forEach(([x, y]) => {
    const [cx, cy] = point(x + 13, y + 9, 4);
    const glow = context.createRadialGradient(cx, cy, 1, cx, cy, 52);
    glow.addColorStop(0, '#33a7d295');
    glow.addColorStop(1, '#33a7d200');
    context.fillStyle = glow;
    context.fillRect(cx - 52, cy - 52, 104, 104);
    cuboid(x, y, 2, 30, 21, 13, ['#7cc5e3', '#33a7d2', '#0d597c'], '#b6dfef');
    cuboid(x + 4, y + 4, 15, 18, 13, 10, ['#dcf0f9', '#5aa7c9', '#1e6e92']);
  });
  for (const [index, x] of [81, 363, 598].entries()) {
    trace([point(x, 347), point(x, 347, 51)], '#4dc0eb', 2);
    const [cx, cy] = point(x, 347, 51);
    const amount = (time / 1800 + index * 0.29) % 1;
    context.beginPath();
    context.ellipse(cx, cy, 9 + amount * 32, 4 + amount * 16, 0, 0, 2 * Math.PI);
    context.lineWidth = 1.5;
    context.strokeStyle = 'rgba(51, 167, 210,' + (1 - amount) * 0.78 + ')';
    context.stroke();
    context.beginPath();
    context.arc(cx, cy, 3, 0, 2 * Math.PI);
    context.fillStyle = '#b6dfef';
    context.fill();
  }
}

function WarehouseFilm() {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const elapsed = useRef(0);
  const [motion, setMotion] = useState(() => !window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = (event: MediaQueryListEvent) => setMotion(!event.matches);
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    const context = canvas?.getContext('2d', { alpha: false });
    if (!canvas || !context) return;

    paintWarehouse(context, elapsed.current);
    if (!motion) return;

    let frame = 0;
    let lastDraw = 0;
    let inView = true;
    let displayed = true;

    const measureDisplayed = () => {
      const target = container ?? canvas;
      const rect = target.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && getComputedStyle(target).display !== 'none';
    };

    const stop = () => {
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
      lastDraw = 0;
    };

    const animate = (now: number) => {
      frame = 0;
      if (document.hidden || !inView || !displayed) {
        lastDraw = 0;
        return;
      }
      if (now - lastDraw >= 1000 / 24) {
        if (lastDraw) elapsed.current += Math.min(now - lastDraw, 80);
        lastDraw = now;
        paintWarehouse(context, elapsed.current);
      }
      frame = requestAnimationFrame(animate);
    };

    const syncLoop = () => {
      displayed = measureDisplayed();
      if (!document.hidden && inView && displayed) {
        if (!frame) {
          lastDraw = 0;
          frame = requestAnimationFrame(animate);
        }
      } else {
        stop();
      }
    };

    let observer: IntersectionObserver | undefined;
    if (typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(
        (entries) => {
          const entry = entries[0];
          inView = Boolean(
            entry &&
            entry.isIntersecting &&
            entry.boundingClientRect.width > 0 &&
            entry.boundingClientRect.height > 0
          );
          syncLoop();
        },
        { threshold: 0.01 }
      );
      observer.observe(container ?? canvas);
    }

    document.addEventListener('visibilitychange', syncLoop);
    window.addEventListener('resize', syncLoop);
    syncLoop();

    return () => {
      stop();
      observer?.disconnect();
      document.removeEventListener('visibilitychange', syncLoop);
      window.removeEventListener('resize', syncLoop);
    };
  }, [motion]);

  const layer = 'absolute inset-0 h-full w-full object-cover object-center';
  return (
    <div ref={containerRef} className="relative isolate min-h-[13rem] overflow-hidden bg-[#101010] md:absolute md:inset-0" aria-label="Warehouse illustration">
      <canvas ref={canvasRef} width={filmSize.width} height={filmSize.height} aria-hidden="true" className={layer} />
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#0c0c0c] via-[#0c0c0c]/15 to-[#0c0c0c]/5 md:bg-[linear-gradient(90deg,#0c0c0c30_0%,#0c0c0c25_49%,#0c0c0cdc_100%),linear-gradient(0deg,#0c0c0c_1%,#0c0c0c00_39%)]" />
      <div className="relative z-10 flex min-h-[13rem] flex-col justify-between gap-6 px-5 py-4 md:h-full md:w-[57%] md:px-10 md:py-9 lg:px-14">
        <div className="flex items-center justify-between gap-3">
          <span className="inline-flex items-center gap-2 rounded-full border border-white/20 bg-[#111111]/80 px-3 py-1.5 text-xs font-medium text-neutral-100"><Radio size={14} className="text-orange-300" aria-hidden="true" /> BLE Analytics</span>
          <button type="button" onClick={() => setMotion(!motion)} aria-label={motion ? 'Pause background animation' : 'Play background animation'}
            className="grid size-11 place-items-center rounded-full border border-white/30 bg-[#111111]/85 text-white hover:bg-neutral-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-orange-300">
            {motion ? <Pause size={17} aria-hidden="true" /> : <Play size={17} aria-hidden="true" />}
          </button>
        </div>
        <div className="md:max-w-xl">
          <p className="font-display text-lg font-semibold tracking-tight text-white md:text-3xl lg:text-4xl">BLE Mobile Asset &amp;<br className="hidden lg:block" /> Workflow Anomaly Analytics</p>
          <p className="mt-2 text-xs text-neutral-300">Warehouse tracking illustration</p>
        </div>
      </div>
    </div>
  );
}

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
    if (submitting || checking) return;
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
    <main className="relative isolate min-h-screen bg-[#101010] text-neutral-950 md:flex md:justify-end">
      <WarehouseFilm />
      <div className="relative z-20 flex items-center justify-center bg-[#fafafa] px-4 py-6 md:min-h-screen md:w-[43%] md:min-w-[358px] md:bg-transparent md:px-6 md:py-9 lg:px-10">
        <section className="w-full max-w-[420px] rounded-2xl border border-neutral-200 bg-white p-6 shadow-xl shadow-neutral-950/15 sm:p-8 md:motion-safe:transition-shadow md:hover:shadow-orange-950/20" aria-labelledby="sign-in-title">
          <div className="mb-5 flex items-center gap-2.5">
            <img src={resolveAppUrl('/app-logo.png')} alt="WMS" className="h-8 w-8 object-contain shrink-0" />
            <h1 id="sign-in-title" className="text-2xl font-bold tracking-tight">{title}</h1>
          </div>
          {initialSetup && <p className="mb-4 text-sm text-neutral-600">Create the first administrator once for this installation.</p>}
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
                <label htmlFor="login-name" className={label}>Name <span className="font-normal text-neutral-500">(optional)</span></label>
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
                  className="absolute inset-y-1 right-1 flex w-10 items-center justify-center rounded-md text-neutral-600 hover:bg-neutral-100"
                  onClick={() => setShowPassword(!showPassword)}>{showPassword ? <EyeOff size={17} /> : <Eye size={17} />}</button>
              </div>
            </div>
            <label className="flex min-h-8 items-center gap-2.5 text-sm text-neutral-700">
              <input type="checkbox" checked={rememberMe} onChange={event => setRememberMe(event.target.checked)} className="size-4 accent-[#0D597C]" />
              Keep me signed in on this browser
            </label>
            {error && <p role="alert" className="flex items-start gap-2 rounded-lg border border-[#B6DFEF] bg-[#EBF6FB] p-3 text-sm text-[#09415B]">
              <AlertCircle size={17} className="mt-0.5 shrink-0" aria-hidden="true" />{error}
            </p>}
            <button type="submit" disabled={submitting || checking} className="group flex min-h-12 w-full items-center justify-center gap-2 rounded-lg bg-orange-700 px-3 font-semibold text-white hover:bg-orange-800 hover:shadow-lg hover:shadow-orange-700/25 motion-safe:transition-all motion-safe:enabled:hover:-translate-y-0.5 motion-safe:enabled:active:translate-y-0 disabled:opacity-60">
              {checking ? 'Connecting to workspace…' : submitting ? 'Please wait…' : submitLabel}
              {!submitting && <ArrowRight size={17} aria-hidden="true" className="motion-safe:transition-transform motion-safe:group-hover:translate-x-1" />}
            </button>
          </form>
          <div className="mt-5 border-t border-neutral-200 pt-4 text-sm text-neutral-600">
            {creating ? 'Already have an account?' : setupRequired ? 'Setting up this installation?' : 'Need an account?'}{' '}
            <button type="button" disabled={submitting || checking} onClick={switchForm} className="rounded font-semibold text-orange-800 decoration-2 underline-offset-4 hover:underline motion-safe:transition-colors hover:text-orange-900">
              {creating ? 'Sign in' : setupRequired ? 'Create administrator' : 'Create account'}
            </button>
          </div>
        </section>
      </div>
    </main>
  );
};
