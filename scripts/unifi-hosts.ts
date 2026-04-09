#!/usr/bin/env npx tsx
/**
 * UniFi API - List Hosts
 * Usage: UNIFI_API_KEY=your_key npx tsx scripts/unifi-hosts.ts
 */

const API_KEY = process.env.UNIFI_API_KEY

if (!API_KEY) {
  console.error('Error: UNIFI_API_KEY environment variable is required')
  console.error('Usage: UNIFI_API_KEY=your_key npx tsx scripts/unifi-hosts.ts')
  process.exit(1)
}

async function listHosts(): Promise<void> {
  const response = await fetch('https://api.ui.com/v1/hosts', {
    method: 'GET',
    headers: {
      'X-API-KEY': API_KEY!,
      'Accept': 'application/json',
    },
  })

  if (!response.ok) {
    const body = await response.text()
    throw new Error(`HTTP ${response.status} ${response.statusText}: ${body}`)
  }

  const data = await response.json()
  console.log(JSON.stringify(data, null, 2))
}

listHosts().catch((err) => {
  console.error('Failed to connect to UniFi API:', err.message)
  process.exit(1)
})
