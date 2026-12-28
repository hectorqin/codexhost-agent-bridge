import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:http'
import { createInterface } from 'node:readline'

export const root = join(process.env.CODEXHOST_DATA_DIR || join(homedir(), '.codexhost'), 'dot-bridge')
export const botIdPattern = /^[a-z][a-z0-9_-]{0,47}$/

export function recipient(id) {
  return id.replace(/^dot-/, '')
}

export function isMuseId(id) {
  return id === 'muse' || id.startsWith('muse-')
}

export function readConfig(directory = root) {
  return JSON.parse(readFileSync(join(directory, 'config.json'), 'utf8').replace(/^\uFEFF/, ''))
}

export function submit(config, data, signal, onEvent) {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port: config.localPort, path: '/submit', method: 'POST',
      agent: false, signal, headers: {
        authorization: 'Bearer ' + config.localKey, 'content-type': 'application/json',
        accept: 'application/x-ndjson'
      }
    }, res => {
      res.on('error', reject)
      const lines = createInterface({ input: res, crlfDelay: Infinity })
      lines.on('error', reject)
      lines.on('line', line => {
        try {
          const result = JSON.parse(line)
          if (result.event) onEvent(result.event)
          else if (res.statusCode === 200 && result.text) resolve(result.text)
          else reject(new Error(result.error || 'Dot 桥接返回异常'))
        } catch (error) {
          reject(error)
          res.destroy()
        }
      })
      lines.on('close', () => reject(new Error('Dot 桥接连接已中断')))
    })
    req.on('error', error => reject(error.code === 'ECONNREFUSED'
      ? new Error('请在 Agent Bridge 管理页启动桥接，或运行 Start.ps1') : error))
    req.end(JSON.stringify(data))
  })
}
