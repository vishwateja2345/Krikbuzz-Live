import { SignJWT, jwtVerify } from 'jose';
import type { Role } from '../../shared/types';

const ISSUER = 'krikbuzz-live';
const AUDIENCE = 'krikbuzz-fans';

export interface TokenClaims {
  sub: string;
  role: Role;
}

/** HS256 JWTs. The role claim is only a hint: every request re-reads the user, so a demoted admin loses access at once. */
export class TokenService {
  private readonly key: Uint8Array;

  constructor(
    secret: string,
    private readonly ttlSeconds: number,
  ) {
    this.key = new TextEncoder().encode(secret);
  }

  async sign(user: { id: string; role: Role; name: string }): Promise<string> {
    return new SignJWT({ role: user.role, name: user.name })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(user.id)
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(`${this.ttlSeconds}s`)
      .sign(this.key);
  }

  async verify(token: string): Promise<TokenClaims | null> {
    try {
      const { payload } = await jwtVerify(token, this.key, { issuer: ISSUER, audience: AUDIENCE, algorithms: ['HS256'] });
      if (typeof payload.sub !== 'string') return null;
      return { sub: payload.sub, role: payload.role === 'admin' ? 'admin' : 'fan' };
    } catch {
      return null;
    }
  }
}
