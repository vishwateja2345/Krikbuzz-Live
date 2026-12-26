import type { ReactNode } from 'react';
import { AuthContext, type AuthApi } from './context';

/** STUB: replaced by the real provider (token check, login/signup, accessible dialog). Keeps the app compiling meanwhile. */
const stub: AuthApi = {
  user: null,
  token: null,
  ready: true,
  login: async () => {
    throw new Error('not implemented');
  },
  signup: async () => {
    throw new Error('not implemented');
  },
  logout: () => undefined,
  openAuth: async () => false,
};

export function AuthProvider({ children }: { children: ReactNode }) {
  return <AuthContext.Provider value={stub}>{children}</AuthContext.Provider>;
}
