import { API_CSP, BASE_SECURITY_HEADERS, DOCUMENT_CSP } from '../utils/security'

export default defineEventHandler((event) => {
  for (const [key, value] of Object.entries(BASE_SECURITY_HEADERS)) {
    setResponseHeader(event, key, value)
  }

  const pathname = getRequestURL(event).pathname
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    setResponseHeader(event, 'Cache-Control', 'no-store')
    setResponseHeader(event, 'Content-Security-Policy', API_CSP)
  } else {
    setResponseHeader(event, 'Content-Security-Policy', DOCUMENT_CSP)
  }
})
