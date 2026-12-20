import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionBar } from '../src/components/SessionBar';
import { CORE_URL, coreUrl } from '../src/lib/config';
import { login, login2fa } from '../src/lib/coreAuth';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const props = { token: null, me: null, health: null, streamState: 'DISCONNECTED' as const, streamDetail: null, onSignOut: () => {} };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('Sign-in bar', () => {
  it('opens on "Sign in (Email + Password)" by default', () => {
    render(<SessionBar {...props} onToken={() => {}} />);
    expect(screen.getByTestId('mode-login').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('mode-login').textContent).toBe('Sign in (Email + Password)');
    expect(screen.getByTestId('login-form')).toBeTruthy();
    expect((screen.getByTestId('login-email') as HTMLInputElement).autocomplete).toBe('username');
    expect((screen.getByTestId('login-password') as HTMLInputElement).type).toBe('password');
  });

  it('the paste-token field is not a password field and opts out of autofill', () => {
    render(<SessionBar {...props} onToken={() => {}} />);
    fireEvent.click(screen.getByTestId('mode-paste'));
    const input = screen.getByTestId('token-input') as HTMLInputElement;
    expect(input.type).toBe('text');
    expect(input.getAttribute('autocomplete')).toBe('off');
    expect(screen.getByTestId('paste-form').getAttribute('autocomplete')).toBe('off');
  });

  it('signs in through Core and hands the access token over', async () => {
    const fetchMock = vi.fn(async () => json({ success: true, token: 'h.p.s', user: { email: 'x' } }));
    vi.stubGlobal('fetch', fetchMock);
    const onToken = vi.fn();
    render(<SessionBar {...props} onToken={onToken} />);
    fireEvent.change(screen.getByTestId('login-email'), { target: { value: 'scada.admin@spaceiot.local' } });
    fireEvent.change(screen.getByTestId('login-password'), { target: { value: 'pw' } });
    fireEvent.submit(screen.getByTestId('login-form'));
    await waitFor(() => expect(onToken).toHaveBeenCalledWith('h.p.s'));
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${CORE_URL}/api/auth/login`);
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('omit');
    expect(JSON.parse(String(init.body))).toEqual({ email: 'scada.admin@spaceiot.local', password: 'pw' });
  });
});

describe('Core login contract (backend/src/controllers/authController.ts)', () => {
  it('reads `token`, handles the 2FA challenge and surfaces Core error messages', async () => {
    const f = vi.fn()
      .mockResolvedValueOnce(json({ success: true, require2FA: true, tempToken: 'tmp' }))
      .mockResolvedValueOnce(json({ success: true, token: 'a.b.c' }))
      .mockResolvedValueOnce(json({ error: 'Invalid credentials', message: 'Email or password is incorrect' }, 401));
    expect(await login('a@b.co', 'x', f as unknown as typeof fetch)).toEqual({ kind: '2fa', tempToken: 'tmp' });
    expect(await login2fa('tmp', '123456', f as unknown as typeof fetch)).toBe('a.b.c');
    expect(f.mock.calls[1][0]).toBe(`${CORE_URL}/api/auth/login-2fa`);
    await expect(login('a@b.co', 'bad', f as unknown as typeof fetch)).rejects.toThrow('Email or password is incorrect');
  });

  it('Core URL defaults to local Core and can be switched off with an empty value', () => {
    expect(coreUrl(undefined)).toBe('http://127.0.0.1:5000');
    expect(coreUrl('http://core.example/ ')).toBe('http://core.example');
    expect(coreUrl('')).toBe('');
  });
});
