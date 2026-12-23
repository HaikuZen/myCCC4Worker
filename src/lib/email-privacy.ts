/**
 * Mask email address for privacy
 * Example: john.doe@example.com -> j***e@e***e.com
 */
export function maskEmail(email: string): string {
  if (!email || !email.includes('@')) {
    return email
  }

  const [localPart, domain] = email.split('@')
  
  // Mask local part: keep first and last character, mask the rest
  let maskedLocal = localPart
  if (localPart.length > 2) {
    maskedLocal = localPart[0] + '*'.repeat(Math.min(localPart.length - 2, 3)) + localPart[localPart.length - 1]
  } else if (localPart.length === 2) {
    maskedLocal = localPart[0] + '*'
  } else {
    maskedLocal = '*'
  }

  // Mask domain: keep first character and TLD, mask the rest
  const domainParts = domain.split('.')
  if (domainParts.length >= 2) {
    const domainName = domainParts[0]
    const tld = domainParts.slice(1).join('.')
    
    let maskedDomain = domainName
    if (domainName.length > 2) {
      maskedDomain = domainName[0] + '*'.repeat(Math.min(domainName.length - 2, 3)) + domainName[domainName.length - 1]
    } else if (domainName.length === 2) {
      maskedDomain = domainName[0] + '*'
    } else {
      maskedDomain = '*'
    }
    
    return `${maskedLocal}@${maskedDomain}.${tld}`
  }

  return `${maskedLocal}@${domain}`
}

/**
 * Hash email for unique identification while preserving privacy
 * Uses SHA-256 to create a one-way hash
 */
export async function hashEmail(email: string): Promise<string> {
  const encoder = new TextEncoder()
  const data = encoder.encode(email.toLowerCase().trim())
  const hashBuffer = await crypto.subtle.digest('SHA-256', data)
  const hashArray = Array.from(new Uint8Array(hashBuffer))
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('')
}
