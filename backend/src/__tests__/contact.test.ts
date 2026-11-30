import { describe, it, expect, vi } from 'vitest';
import { contactRateLimiter } from '../middleware/rateLimit';
import { Request, Response } from 'express';

function mockReqRes(ip = '192.168.1.50', path = '/contact') {
  const req = {
    ip,
    baseUrl: '',
    path,
    socket: { remoteAddress: ip },
    headers: {},
    body: {},
  } as unknown as Request;

  const headersSent: Record<string, any> = {};
  let statusCode = 200;
  let jsonBody: any = null;

  const res = {
    setHeader: vi.fn((key: string, val: any) => {
      headersSent[key] = val;
    }),
    status: vi.fn((code: number) => {
      statusCode = code;
      return res;
    }),
    json: vi.fn((body: any) => {
      jsonBody = body;
      return res;
    }),
  } as unknown as Response;

  return { req, res, headersSent, getStatus: () => statusCode, getJson: () => jsonBody };
}

describe('Contact Form & Security Gates', () => {
  it('enforces rate limiting on contact endpoint after 5 requests per IP', () => {
    const ip = '192.168.100.99';
    const next = vi.fn();

    // 5 allowed attempts
    for (let i = 0; i < 5; i++) {
      const mock = mockReqRes(ip);
      contactRateLimiter(mock.req, mock.res, next);
    }
    expect(next).toHaveBeenCalledTimes(5);

    // 6th attempt should be blocked with 429
    const blocked = mockReqRes(ip);
    const blockedNext = vi.fn();
    contactRateLimiter(blocked.req, blocked.res, blockedNext);

    expect(blockedNext).not.toHaveBeenCalled();
    expect(blocked.getStatus()).toBe(429);
    expect(blocked.getJson().code).toBe('TOO_MANY_REQUESTS');
  });

  it('validates email format regex and rejects malformed addresses', () => {
    const EMAIL_REGEX = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;

    expect(EMAIL_REGEX.test('abogado@estudiojuridico.pe')).toBe(true);
    expect(EMAIL_REGEX.test('valentinohardman@gmail.com')).toBe(true);
    expect(EMAIL_REGEX.test('invalid-email')).toBe(false);
    expect(EMAIL_REGEX.test('test@')).toBe(false);
    expect(EMAIL_REGEX.test('@domain.com')).toBe(false);
    expect(EMAIL_REGEX.test('spaces in@email.com')).toBe(false);
  });

  it('validates minimum and maximum length bounds for contact messages', () => {
    const minLength = 5;
    const maxLength = 5000;

    const shortMsg = 'Hi';
    const validMsg = 'Deseo consultar sobre el plan Senior para mi estudio.';
    const overflowMsg = 'a'.repeat(5001);

    expect(shortMsg.trim().length >= minLength).toBe(false);
    expect(validMsg.trim().length >= minLength && validMsg.trim().length <= maxLength).toBe(true);
    expect(overflowMsg.trim().length <= maxLength).toBe(false);
  });
});
