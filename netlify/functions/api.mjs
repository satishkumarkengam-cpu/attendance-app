// Netlify Function: every /api/* request of the manager website and the billing-PC sync.
import { getStore } from '@netlify/blobs';
import { createHandler } from '../lib/api.mjs';

const handler = createHandler({ getStore, env: (name) => Netlify.env.get(name) });

export default (req, context) => handler(req, context);

export const config = { path: '/api/*' };
