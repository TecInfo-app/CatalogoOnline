import { auth } from './firebase';
import { getSellers } from './store';
import { Seller } from '../types';

export const BACKEND_WORKER_URL = 'https://vercos.iranildo-jobs.workers.dev';

interface InMemorySellerToken {
  token: string;
  ownerEmail: string;
  sellerId: string;
  expiresAt: number;
}

// Held strictly in JS memory — never persisted to localStorage/sessionStorage
let sellerTokenCache: InMemorySellerToken | null = null;

export const clearSellerBackendToken = () => {
  sellerTokenCache = null;
};

export const ensureSellerBackendToken = async (
  ownerEmail: string,
  seller: Pick<Seller, 'id' | 'email' | 'phone'>
): Promise<string | null> => {
  const cleanOwner = ownerEmail.trim().toLowerCase();
  const now = Date.now();

  if (
    sellerTokenCache &&
    sellerTokenCache.ownerEmail === cleanOwner &&
    sellerTokenCache.sellerId === seller.id &&
    sellerTokenCache.expiresAt - 60_000 > now
  ) {
    return sellerTokenCache.token;
  }

  try {
    const res = await fetch(`${BACKEND_WORKER_URL}/auth/seller-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ownerEmail: cleanOwner,
        sellerId: seller.id,
        email: seller.email,
        phone: seller.phone,
      }),
    });

    if (!res.ok) {
      return null;
    }

    const data = await res.json();
    if (data?.token) {
      const ttlMs = (Number(data.expiresIn) || 43200) * 1000;
      sellerTokenCache = {
        token: data.token,
        ownerEmail: cleanOwner,
        sellerId: seller.id,
        expiresAt: now + ttlMs,
      };
      return data.token;
    }
  } catch (err) {
    console.warn('Could not obtain seller backend session token:', err);
  }

  return null;
};

export const getBackendAuthHeaders = async (
  ownerEmail?: string
): Promise<Record<string, string>> => {
  if (auth.currentUser) {
    const idToken = await auth.currentUser.getIdToken();
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    };
  }

  const savedSellerSession = localStorage.getItem('vitrine_pay_seller_session');
  if (savedSellerSession) {
    try {
      const parsed = JSON.parse(savedSellerSession);
      const targetOwner = ownerEmail || parsed.ownerEmail;
      if (targetOwner && parsed.sellerId) {
        const sellers = getSellers(targetOwner);
        const matched = sellers.find((s) => s.id === parsed.sellerId);
        if (matched) {
          const token = await ensureSellerBackendToken(targetOwner, matched);
          if (token) {
            return {
              'Content-Type': 'application/json',
              'X-Seller-Token': token,
            };
          }
        }
      }
    } catch (err) {
      console.warn('Failed to resolve seller backend auth:', err);
    }
  }

  throw new Error('Autenticação necessária. Faça login novamente no sistema.');
};

export const getAsaasEnvSlug = (env?: 'sandbox' | 'production'): 'sandbox' | 'production' =>
  env === 'production' ? 'production' : 'sandbox';

export const getStoreSecretSuffix = (email: string): string =>
  String(email || '')
    .trim()
    .toLowerCase()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

export const getExpectedAsaasSecretNames = (email: string) => {
  const suffix = getStoreSecretSuffix(email);
  return {
    production: suffix ? `ASAAS_PROD_${suffix}` : 'ASAAS_API_KEY_PRODUCTION',
    sandbox: suffix ? `ASAAS_SANDBOX_${suffix}` : 'ASAAS_API_KEY_SANDBOX',
  };
};
