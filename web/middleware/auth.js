import { queryOne } from '../db/pool.js';

/**
 * Require any authenticated user. Redirects to /login for HTML requests,
 * returns 401 JSON for API/WS requests.
 */
export function requireAuth(req, res, next) {
  if (!req.session?.userId) {
    const wantsJson = req.headers.accept?.includes('application/json')
      || req.path.startsWith('/api/');
    if (wantsJson) return res.status(401).json({ error: 'Unauthorized' });
    const next_ = encodeURIComponent(req.originalUrl);
    return res.redirect(`/login?next=${next_}`);
  }
  next();
}

/**
 * Require admin role. Returns 403 for non-admins.
 */
export function requireAdmin(req, res, next) {
  if (!req.session?.userId) {
    const wantsJson = req.path.startsWith('/api/');
    if (wantsJson) return res.status(401).json({ error: 'Unauthorized' });
    return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
  }
  if (req.session.role !== 'admin') {
    return res.status(403).json({ error: 'Forbidden' });
  }
  next();
}

/**
 * Require that the authenticated user owns the site at req.params.name,
 * or is an admin. Used for DELETE /api/test-sites/:name.
 */
export async function requireSiteOwner(req, res, next) {
  if (!req.session?.userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (req.session.role === 'admin') return next();
  try {
    const site = await queryOne(
      'SELECT user_id FROM sites WHERE name = $1 AND status != $2',
      [req.params.name, 'deleted']
    );
    if (!site) return res.status(404).json({ error: 'Not found' });
    if (site.user_id !== req.session.userId) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    next();
  } catch (e) {
    next(e);
  }
}
