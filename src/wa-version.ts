import {
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  type WAVersion,
} from 'baileys'

export interface VersionFetchResult {
  version: WAVersion
  isLatest: boolean
  error?: unknown
}

export interface ResolveVersionDeps {
  fetchWaWebVersion?: () => Promise<VersionFetchResult>
  fetchBaileysVersion?: () => Promise<VersionFetchResult>
}

export const RECONNECT_DELAY_MS = 3000

/**
 * Mengambil versi WhatsApp Web terbaru langsung dari sw.js agar tidak ditolak server (error 405),
 * dengan fallback ke versi Baileys jika fetch langsung gagal.
 */
export async function resolveWhatsAppVersion(
  deps?: ResolveVersionDeps,
): Promise<WAVersion> {
  const fetchWaWeb = deps?.fetchWaWebVersion ?? fetchLatestWaWebVersion
  const fetchBaileys = deps?.fetchBaileysVersion ?? fetchLatestBaileysVersion

  let waWebResult: VersionFetchResult | null = null
  try {
    waWebResult = await fetchWaWeb()
    if (waWebResult.isLatest && !waWebResult.error) {
      return waWebResult.version
    }
    console.warn(
      '[WhatsApp] Gagal mengambil versi terbaru dari WhatsApp Web, mencoba fallback Baileys...',
    )
  } catch (err) {
    console.warn(
      '[WhatsApp] Error mengambil versi WhatsApp Web, mencoba fallback Baileys:',
      err,
    )
  }

  try {
    const baileysResult = await fetchBaileys()
    return baileysResult.version
  } catch (err) {
    if (waWebResult?.version) {
      return waWebResult.version
    }
    throw err
  }
}
