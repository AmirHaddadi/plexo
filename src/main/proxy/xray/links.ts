import { join } from 'node:path'
import { app } from 'electron'
import { readJson, updateJson } from '../../jsonFile'
import { sealSecret, unsealSecret } from '../../settings'
import { linkKey, parseLink, splitLinks, type LinkProfile } from './profiles'

/**
 * Share links pasted into Plexo. A link holds the server's password, so it is kept as proxy
 * passwords are: sealed with the computer's keychain, or, with none, only until Plexo quits.
 */

interface SavedLink {
  key: string
  sealed: string
}

function storePath(): string {
  return join(app.getPath('userData'), 'xray-links.json')
}

/** Links this session couldn't seal, by key. */
const inMemory = new Map<string, string>()

export interface StoredLink {
  key: string
  link: string
  profile?: LinkProfile
  unsupported?: string
}

function parsed(key: string, link: string): StoredLink {
  try {
    return { key, link, profile: parseLink(link) }
  } catch (error) {
    return { key, link, unsupported: (error as Error).message }
  }
}

async function saved(): Promise<SavedLink[]> {
  const file = (await readJson(storePath())) as { links?: SavedLink[] } | undefined
  return Array.isArray(file?.links)
    ? file.links.filter((l) => typeof l?.key === 'string' && typeof l?.sealed === 'string')
    : []
}

export async function loadLinks(): Promise<StoredLink[]> {
  const result: StoredLink[] = []
  for (const { key, sealed } of await saved()) {
    const link = unsealSecret(sealed)
    if (link) result.push(parsed(key, link))
  }
  for (const [key, link] of inMemory) result.push(parsed(key, link))
  return result
}

/** Adds every link in `text` (one a line, or a base64 subscription). Says how many were new,
 * and why the others weren't taken. */
export async function addLinks(text: string): Promise<{ added: number; errors: string[] }> {
  const errors: string[] = []
  const fresh: { key: string; link: string }[] = []
  const known = new Set([...(await saved()).map((l) => l.key), ...inMemory.keys()])
  for (const link of splitLinks(text)) {
    try {
      parseLink(link)
    } catch (error) {
      errors.push(`${link.slice(0, 24)}…: ${(error as Error).message}`)
      continue
    }
    const key = linkKey(link)
    if (known.has(key)) continue
    known.add(key)
    fresh.push({ key, link })
  }
  const sealedLinks: SavedLink[] = []
  for (const { key, link } of fresh) {
    const sealed = sealSecret(link)
    if (sealed) sealedLinks.push({ key, sealed })
    else inMemory.set(key, link)
  }
  if (sealedLinks.length) {
    await updateJson(storePath(), (current) => {
      const links = ((current as { links?: SavedLink[] } | undefined)?.links ?? []).concat(
        sealedLinks
      )
      return { links }
    })
  }
  return { added: fresh.length, errors }
}

export async function removeLink(key: string): Promise<void> {
  inMemory.delete(key)
  await updateJson(storePath(), (current) => ({
    links: ((current as { links?: SavedLink[] } | undefined)?.links ?? []).filter(
      (l) => l.key !== key
    )
  }))
}
