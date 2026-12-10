import type { User } from '../types/index.js';

export function hasPermission(user: User | null | undefined, permission: string): boolean {
  if (!user) return false;
  if (user.role_name === 'Administrator') return true;
  return Array.isArray(user.permissions) && user.permissions.includes(permission);
}

export function isAdminUser(user: User | null | undefined): boolean {
  return user?.role_name === 'Administrator';
}

export function isManagerOrAdmin(user: User | null | undefined): boolean {
  return user?.role_name === 'Administrator' || user?.role_name === 'Warehouse Manager';
}

export function isOperatorUser(user: User | null | undefined): boolean {
  return user?.role_name === 'Operator';
}
