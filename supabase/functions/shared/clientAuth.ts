// Client token verification utilities (AniList-only)
// Verifies user access tokens with AniList GraphQL API and returns verified user info

export interface VerifiedUser {
  provider_user_id: string;
  username: string;
  avatar_url?: string;
  provider: string;
}

export function normalizeClientType(clientType: string): string {
  const normalized = String(clientType || '').toLowerCase().trim();
  return normalized === 'anilist' ? 'anilist' : '';
}

/**
 * Verify AniList access token
 */
async function verifyAnilistToken(accessToken: string): Promise<VerifiedUser | null> {
  try {
    const res = await fetch("https://graphql.anilist.co", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        query: "query { Viewer { id name avatar { large } } }",
      }),
    });

    if (!res.ok) {
      const errorText = await res.text();
      console.error('AniList token verification failed:', res.status, errorText);
      return null;
    }

    const data = await res.json();
    const viewer = data?.data?.Viewer;

    if (!viewer || !viewer.id) {
      console.error('AniList: No viewer data in response');
      return null;
    }

    return {
      provider_user_id: String(viewer.id),
      username: viewer.name,
      avatar_url: viewer.avatar?.large || undefined,
      provider: 'anilist',
    };
  } catch (error) {
    console.error('AniList verification error:', error);
    return null;
  }
}

// Provider verification functions mapping (AniList only)
const providerVerifiers: Record<string, (token: string) => Promise<VerifiedUser | null>> = {
  anilist: verifyAnilistToken,
};

/**
 * Verify client access token with AniList.
 * Rejects any unsupported provider (including MAL and Simkl).
 */
export async function verifyClientToken(
  clientType: string,
  accessToken: string
): Promise<VerifiedUser | null> {
  if (!clientType || !accessToken || !String(accessToken).trim()) {
    return null;
  }

  const normalizedType = normalizeClientType(clientType);
  const verifier = providerVerifiers[normalizedType];
  if (!verifier) {
    console.error(`Unsupported client type: ${clientType} (only anilist is supported)`);
    return null;
  }

  return await verifier(String(accessToken).trim());
}

/**
 * Get list of supported client types
 */
export function getSupportedClientTypes(): string[] {
  return Object.keys(providerVerifiers);
}

/**
 * Check if a client type is supported
 */
export function isClientTypeSupported(clientType: string): boolean {
  const normalized = normalizeClientType(clientType);
  return normalized !== '' && normalized in providerVerifiers;
}
