import { revalidateTag } from 'next/cache';
import { type NextRequest, NextResponse } from 'next/server';
import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Whoever may call this route can make the app render its pages again and again,
 * so it needs a secret. Set REVALIDATE_SECRET (e.g. `openssl rand -hex 32`) and send
 * it as a header. In a URL it would end up in logs and in the browser history.
 */
function isAuthorized(request: NextRequest): boolean {
  const secret = process.env.REVALIDATE_SECRET;
  if (!secret) return false; // not configured: closed, not open
  const hash = (text: string) => createHash('sha256').update(text).digest();
  const given = request.headers.get('x-revalidate-secret') ?? '';
  return timingSafeEqual(hash(given), hash(secret));
}

export async function GET(request: NextRequest) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const tag = request.nextUrl.searchParams.get('tag');

  if (!tag) {
    return NextResponse.json({ error: 'Missing ?tag= parameter' }, { status: 400 });
  }

  revalidateTag(tag, { expire: 0 });

  return NextResponse.json({ revalidated: true, tag });
}
