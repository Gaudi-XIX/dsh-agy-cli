// Transport for the Antigravity provider RPCs (cloudcode-pa.googleapis.com).
//
// It was one private function inside web/router.ts, used only by the quota
// panel. The model-catalog reader needs the same call (same token, same
// identity headers, same proxy tier chain), so the transport became a module
// of its own: one implementation, two callers.
//
// The identity headers are load-bearing. Google answers a *different* payload
// for the same endpoint depending on which client asks: with a terse UA,
// daily's `retrieveUserQuotaSummary` omits the Gemini group entirely. Sending
// the full CLI identity is what makes the provider report this account's real
// numbers — and its real per-model context window.
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'

export const CLOUD_CODE_API_VERSION = '1.4.2'

export const AGY_IDENTITY_HEADERS: Record<string, string> = {
  'User-Agent': `antigravity/cli/${CLOUD_CODE_API_VERSION} (aidev_client; os_type=windows; arch=amd64; auth_method=consumer)`,
  'X-Goog-Api-Client': 'antigravity/cli/1.4.2 aidev_client windows/amd64 consumer',
}

const REQUEST_TIMEOUT_MS = 10_000

function fetchHttpsDirect(targetUrlStr: string, accessToken: string, body: string): Promise<any> {
  return new Promise((resolve, reject) => {
    try {
      const targetUrl = new URL(targetUrlStr)
      const httpsReq = https.request(
        {
          host: targetUrl.hostname,
          path: targetUrl.pathname + targetUrl.search,
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            ...AGY_IDENTITY_HEADERS,
            'Content-Length': Buffer.byteLength(body),
          },
          timeout: REQUEST_TIMEOUT_MS,
        },
        (httpsRes) => {
          const chunks: Buffer[] = []
          httpsRes.on('data', (d) => chunks.push(d))
          httpsRes.on('end', () => {
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
            } catch (e) {
              // A non-JSON body is still an HTTP status: 407/502 from the proxy or
              // the upstream lands here, and the classifier needs that number to
              // tell "credential" from "transport".
              reject(Object.assign(e instanceof Error ? e : new Error(String(e)), { httpStatus: httpsRes.statusCode }))
            }
          })
        },
      )
      httpsReq.on('timeout', () => {
        httpsReq.destroy(new Error('HTTPS pa.googleapis.com timed out after 10000ms'))
      })
      httpsReq.on('error', (err) => reject(err))
      httpsReq.write(body)
      httpsReq.end()
    } catch (e) {
      reject(e)
    }
  })
}

export function fetchHttpsThroughHttpProxy(
  targetUrlStr: string,
  accessToken: string,
  proxyUrl?: string,
  body: string = '{}',
): Promise<any> {
  const effectiveProxy = proxyUrl
  if (!effectiveProxy) return fetchHttpsDirect(targetUrlStr, accessToken, body)
  return new Promise((resolve, reject) => {
    try {
      const targetUrl = new URL(targetUrlStr)
      const proxy = new URL(effectiveProxy)

      const connectReq = http.request({
        host: proxy.hostname,
        port: proxy.port,
        method: 'CONNECT',
        path: `${targetUrl.hostname}:443`,
        timeout: REQUEST_TIMEOUT_MS,
      })

      connectReq.on('timeout', () => {
        connectReq.destroy(new Error('Proxy CONNECT timed out after 10000ms'))
      })

      connectReq.on('connect', (res, socket) => {
        if (res.statusCode !== 200) {
          socket.destroy()
          reject(new Error(`Proxy CONNECT failed with status: ${res.statusCode}`))
          return
        }

        const tlsSocket = tls.connect(
          {
            socket,
            servername: targetUrl.hostname,
            // A CONNECT that succeeds says nothing about the tunnel: the TLS
            // handshake beyond it can stall forever, and this promise used to
            // have no bound for that stage at all. `timeout` here is what keeps
            // a half-open proxy tunnel from hanging the whole quota chain.
            timeout: REQUEST_TIMEOUT_MS,
          },
          () => {
            const httpsReq = https.request(
              {
                host: targetUrl.hostname,
                path: targetUrl.pathname + targetUrl.search,
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${accessToken}`,
                  'Content-Type': 'application/json',
                  ...AGY_IDENTITY_HEADERS,
                  'Content-Length': Buffer.byteLength(body),
                },
                createConnection: () => tlsSocket,
                timeout: REQUEST_TIMEOUT_MS,
              },
              (httpsRes) => {
                const chunks: Buffer[] = []
                httpsRes.on('data', (d) => chunks.push(d))
                httpsRes.on('end', () => {
                  try {
                    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
                    resolve(parsed)
                  } catch (e) {
                    reject(Object.assign(e instanceof Error ? e : new Error(String(e)), { httpStatus: httpsRes.statusCode }))
                  }
                })
              },
            )

            httpsReq.on('timeout', () => {
              httpsReq.destroy(new Error('HTTPS pa.googleapis.com timed out after 10000ms'))
            })
            httpsReq.on('error', (err) => reject(err))
            httpsReq.write(body)
            httpsReq.end()
          },
        )

        tlsSocket.on('error', (err) => reject(err))
        tlsSocket.on('timeout', () => {
          tlsSocket.destroy(new Error('TLS handshake with the quota host timed out after 10000ms'))
        })
      })

      connectReq.on('error', (err) => reject(err))
      connectReq.end()
    } catch (e) {
      reject(e)
    }
  })
}
