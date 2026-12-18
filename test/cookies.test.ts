// The cookie jar of a published URL: what it keeps of Set-Cookie and what it sends back.
import { expect, test } from 'vite-plus/test';
import { CookieJar } from '../src/web/cookies.ts';

test('sends back what was set, the longer path first, then the earlier', () => {
  const jar = new CookieJar();
  expect(jar.header('/')).toBeUndefined();
  jar.set('sid=abc; Path=/; HttpOnly; Secure; SameSite=Strict; Domain=example.com', '/login');
  jar.set('theme=dark', '/');
  jar.set('admin=1; Path=/admin', '/login');
  expect(jar.header('/')).toBe('sid=abc; theme=dark');
  expect(jar.header('/admin/users?page=2')).toBe('admin=1; sid=abc; theme=dark');
});

test('a path holds for itself and what lies under it', () => {
  const jar = new CookieJar();
  jar.set('a=1; Path=/app', '/');
  jar.set('b=2; Path=/app/', '/');
  expect(jar.header('/app')).toBe('a=1');
  expect(jar.header('/app/')).toBe('b=2; a=1');
  expect(jar.header('/app/x')).toBe('b=2; a=1');
  expect(jar.header('/application')).toBeUndefined();
});

test('without a Path, the cookie belongs to the directory of the request', () => {
  const jar = new CookieJar();
  jar.set('deep=1', '/shop/cart/add?item=3');
  jar.set('top=1', '/page');
  jar.set('odd=1; Path=relative', '/a/b');
  expect(jar.header('/shop/cart')).toBe('deep=1; top=1');
  expect(jar.header('/shop')).toBe('top=1');
  expect(jar.header('/a/x')).toBe('odd=1; top=1');
});

test('a cookie set again replaces the value and keeps its place', () => {
  const jar = new CookieJar();
  jar.set('a=1', '/');
  jar.set('b=2', '/');
  jar.set('a=3', '/');
  expect(jar.header('/')).toBe('a=3; b=2');
});

test('Max-Age and Expires end a cookie; Max-Age wins', () => {
  const jar = new CookieJar();
  const now = Date.parse('2026-12-18T12:00:00Z');
  jar.set('short=1; Max-Age=60', '/', now);
  jar.set('dated=1; Expires=Fri, 18 Dec 2026 12:10:00 GMT', '/', now);
  jar.set('both=1; Expires=Fri, 18 Dec 2026 12:10:00 GMT; Max-Age=30', '/', now);
  jar.set('kept=1; Expires=not a date; Max-Age=soon', '/', now);
  expect(jar.header('/', now)).toBe('short=1; dated=1; both=1; kept=1');
  expect(jar.header('/', now + 31_000)).toBe('short=1; dated=1; kept=1');
  expect(jar.header('/', now + 61_000)).toBe('dated=1; kept=1');
  expect(jar.header('/', now + 601_000)).toBe('kept=1');
});

test('a logout removes the cookie: Max-Age=0, or a date in the past', () => {
  const jar = new CookieJar();
  jar.set('sid=abc; Path=/', '/login');
  jar.set('other=1; Path=/', '/login');
  jar.set('sid=; Path=/; Max-Age=0', '/logout');
  expect(jar.header('/')).toBe('other=1');
  jar.set('other=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT', '/logout');
  expect(jar.header('/')).toBeUndefined();
});

test('ignores a header without a name, keeps a value with an equals sign', () => {
  const jar = new CookieJar();
  jar.set('no-pair-here', '/');
  jar.set('=nameless', '/');
  jar.set('token=a=b==; Path=/', '/');
  jar.set('empty=', '/');
  expect(jar.header('/')).toBe('token=a=b==; empty=');
});
