import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { meResponse } from '../contract';
import { checked } from '../lib/validate';

export const meRoutes = new Hono<AppEnv>();

/** Who am I? Roles come from the database, never from the browser. */
meRoutes.get('/', async (c) => {
  const session = c.get('session');
  const admin = c.get('admin');
  const person = c.get('person');

  if (admin) {
    return c.json(checked(meResponse, {
      role: 'admin',
      email: admin.email,
      // Admins need the authenticator step (aal2) before any admin data (R8), unless this browser passed it in the last 24 hours.
      needsSecondStep: session.aal !== 'aal2' && c.get('trusted') !== true,
      staffRole: admin.role ?? 'owner',
      ...(c.get('testMode') ? { testMode: true } : {}),
    }));
  }
  return c.json(checked(meResponse, {
    role: 'client',
    email: person!.email,
    displayName: person!.displayName,
    isApprover: await c.get('deps').directory.isApprover(person!.id),
    ...(c.get('testMode') ? { testMode: true } : {}),
  }));
});
