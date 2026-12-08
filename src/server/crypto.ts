import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

const KNOWN_WEAK_SECRETS = new Set([
  'ble-analytics-dev-jwt-secret-key-2026',
  'ble-analytics-dev-aes-secret-32b',
  'change-me-in-production-ble-analytics-jwt-key',
  'change-me-in-production-32-char-aes-key',
  'changeme',
  'secret',
  'password',
  'default',
  'jwt_secret',
  'credentials_secret',
]);

let cachedRuntimeJwtSecret: string | null = null;
let cachedRuntimeCredSecret: string | null = null;

export function isProductionRuntime(): boolean {
  return process.env.NODE_ENV === 'production' || process.env.npm_lifecycle_event === 'start';
}

function isManagedRuntimeFallbackAllowed(): boolean {
  return !process.env.DATABASE_URL?.trim() &&
    Boolean(process.env.K_SERVICE || process.env.RENDER || process.env.RENDER_SERVICE_ID);
}

function resolveRuntimeSecretsPath(): string {
  const configuredDir = process.env.DATA_DIR?.trim();
  const baseDir = configuredDir ? path.resolve(configuredDir) : path.resolve(process.cwd(), 'data');
  return path.join(baseDir, '.runtime_secrets.json');
}

function getOrCreateRuntimeSecret(keyName: 'jwtSecret' | 'credentialsSecret'): string {
  if (keyName === 'jwtSecret' && cachedRuntimeJwtSecret) return cachedRuntimeJwtSecret;
  if (keyName === 'credentialsSecret' && cachedRuntimeCredSecret) return cachedRuntimeCredSecret;

  const filePath = resolveRuntimeSecretsPath();
  let stored: Record<string, string> = {};
  try {
    if (fs.existsSync(filePath)) {
      stored = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, string>;
    }
  } catch {
    stored = {};
  }

  let value = typeof stored[keyName] === 'string' && stored[keyName].length >= 32 ? stored[keyName] : '';
  if (!value) {
    value = crypto.randomBytes(32).toString('hex');
    stored[keyName] = value;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, JSON.stringify(stored, null, 2), { mode: 0o600 });
    } catch {
      // Ephemeral in-memory cryptographic secret fallback if DATA_DIR is read-only
    }
  }

  if (keyName === 'jwtSecret') cachedRuntimeJwtSecret = value;
  else cachedRuntimeCredSecret = value;
  return value;
}

export function validateSecretStrength(name: string, value: string | undefined): string {
  const trimmed = (value || '').trim();
  if (!trimmed) {
    throw new Error(`[Security] Missing required production secret: ${name}`);
  }
  if (KNOWN_WEAK_SECRETS.has(trimmed.toLowerCase()) || trimmed.toLowerCase().includes('change-me')) {
    throw new Error(`[Security] Insecure placeholder value configured for ${name}. Generate a strong random secret.`);
  }
  if (trimmed.length < 32) {
    throw new Error(`[Security] ${name} is too weak (must be at least 32 characters in production).`);
  }
  if (new Set(trimmed).size < 6) {
    throw new Error(`[Security] ${name} lacks sufficient entropy in production.`);
  }
  return trimmed;
}

export function validateProductionSecrets(): void {
  if (!isProductionRuntime()) return;

  const envJwt = process.env.JWT_SECRET?.trim();
  if (envJwt) {
    validateSecretStrength('JWT_SECRET', envJwt);
  } else if (isManagedRuntimeFallbackAllowed()) {
    console.warn('[Security] JWT_SECRET not set in managed host environment; using generated 256-bit runtime secret persisted in DATA_DIR.');
    getOrCreateRuntimeSecret('jwtSecret');
  } else {
    validateSecretStrength('JWT_SECRET', envJwt);
  }

  const envCred = process.env.CREDENTIALS_SECRET?.trim();
  if (envCred) {
    validateSecretStrength('CREDENTIALS_SECRET', envCred);
  } else if (isManagedRuntimeFallbackAllowed()) {
    console.warn('[Security] CREDENTIALS_SECRET not set in managed host environment; using generated 256-bit runtime secret persisted in DATA_DIR.');
    getOrCreateRuntimeSecret('credentialsSecret');
  } else {
    validateSecretStrength('CREDENTIALS_SECRET', envCred);
  }
}

function getJwtSecret(): string {
  const configured = process.env.JWT_SECRET?.trim();
  if (isProductionRuntime()) {
    if (configured) return validateSecretStrength('JWT_SECRET', configured);
    if (isManagedRuntimeFallbackAllowed()) return getOrCreateRuntimeSecret('jwtSecret');
    return validateSecretStrength('JWT_SECRET', configured);
  }
  if (configured) {
    return configured;
  }
  return getOrCreateRuntimeSecret('jwtSecret');
}

function getRawCredentialsSecret(): string {
  const configured = process.env.CREDENTIALS_SECRET?.trim();
  if (isProductionRuntime()) {
    if (configured) return validateSecretStrength('CREDENTIALS_SECRET', configured);
    if (isManagedRuntimeFallbackAllowed()) return getOrCreateRuntimeSecret('credentialsSecret');
    return validateSecretStrength('CREDENTIALS_SECRET', configured);
  }
  if (configured) {
    return configured;
  }
  return getOrCreateRuntimeSecret('credentialsSecret');
}

function getAesKey(): Buffer {
  return crypto.createHash('sha256').update(getRawCredentialsSecret()).digest();
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function hashPassword(password: string): string {
  return bcrypt.hashSync(password, 10);
}

export function verifyPassword(password: string, hash: string): boolean {
  return bcrypt.compareSync(password, hash);
}

export interface JwtPayload {
  userId: number;
  username: string;
  roleName: string;
  permissions: string[];
  rememberMe?: boolean;
}

export function signToken(payload: JwtPayload, rememberMe = false): string {
  const tokenPayload: JwtPayload = rememberMe ? { ...payload, rememberMe: true } : payload;
  return jwt.sign(tokenPayload, getJwtSecret(), { expiresIn: rememberMe ? '30d' : '24h' });
}

export function verifyToken(token: string): JwtPayload | null {
  try {
    return jwt.verify(token, getJwtSecret()) as JwtPayload;
  } catch {
    return null;
  }
}

export function encryptCredential(plaintext: string): string {
  if (!plaintext) return '';
  const iv = crypto.randomBytes(12);
  const key = getAesKey();
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptCredential(ciphertext: string): string {
  if (!ciphertext) return '';
  const parts = ciphertext.split(':');
  if (parts.length !== 3) return '';
  try {
    const iv = Buffer.from(parts[0], 'hex');
    const tag = Buffer.from(parts[1], 'hex');
    const data = Buffer.from(parts[2], 'hex');
    const key = getAesKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

export function maskSecret(value: string): string {
  if (!value) return '';
  if (value.length <= 4) return '••••';
  return `${'•'.repeat(Math.min(12, value.length - 4))}${value.slice(-4)}`;
}
