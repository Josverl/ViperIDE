/*
 * SPDX-FileCopyrightText: 2026 Jos Verlinde
 * SPDX-License-Identifier: MIT
 */

import { assert } from 'chai'
import { rejects } from 'node:assert/strict'

import { MpRawMode } from '../../src/rawmode.js'
import { FsCache } from '../../src/fs_cache.js'
import { MicroPythonWASM } from '../../src/transports/vm.js'
import { loadMicroPython } from '@micropython/micropython-webassembly-pyscript/micropython.mjs'

describe('MpRawMode device information', () => {
    it('returns the MicroPython platform and optional build identifier', async () => {
        const raw = new MpRawMode(null)
        raw.exec = async () =>
            'Raspberry Pi Pico2 with RP2350|abc123|1.28.0|rp2|MicroPython 1.28.0|rp2|' +
            'RPI_PICO2|5|6|3|:/lib|micropython|1.28.0|rp2|RPI_PICO2||RP2350\n'

        assert.deepInclude(await raw.getDeviceInfo(), {
            family: 'micropython',
            firmware_version: '1.28.0',
            port: 'rp2',
            board_id: 'RPI_PICO2',
            cpu: 'RP2350',
            platform: 'rp2',
            build: 'RPI_PICO2',
            mpy_arch: 'armv7m',
            mpy_ver: 6,
            mpy_sub: 3,
        })

    })

    it('uses an empty build identifier when the device does not provide one', async () => {
        const raw = new MpRawMode(null)
        raw.exec = async () =>
            'WebAssembly|abc123|1.28.0|webassembly|MicroPython 1.28.0|webassembly||0|0|0|:.frozen:/lib\n'

        const info = await raw.getDeviceInfo()

        assert.strictEqual(info.platform, 'webassembly')
        assert.strictEqual(info.build, '')
        assert.strictEqual(info.family, 'micropython')
        assert.strictEqual(info.firmware_version, '1.28.0')
        assert.strictEqual(info.port, 'webassembly')
        assert.strictEqual(info.board_id, '')
    })
})

describe('MpRawMode optional ROMFS access', function () {
    this.timeout(30000)
    let port
    let raw

    before(async () => {
        port = new MicroPythonWASM(loadMicroPython, {
            populateFS: mp => {
                mp.FS.mkdir('/rom')
                mp.FS.mkdir('/rom/lib')
                mp.FS.writeFile('/rom/lib/empty.py', '')
                mp.FS.writeFile('/normal.py', 'value = 1')
            },
        })
        await port.requestAccess()
        await port.connect()
        raw = await MpRawMode.begin(port)
    })

    after(async () => {
        if (raw) { await raw.end() }
        if (port) { await port.disconnect() }
    })

    it('distinguishes an unavailable optional file from an empty file without caching absence', async () => {
        const cache = new FsCache()
        assert.isNull(await cache.readFile(raw, '/rom/lib/later.py', { optional: true }))
        await rejects(() => raw.readFile('/rom/lib/later.py'), /OSError/)
        await raw.writeFile('/rom/lib/later.py', 'answer = 42')
        assert.strictEqual(
            new TextDecoder().decode(await cache.readFile(raw, '/rom/lib/later.py', { optional: true })),
            'answer = 42',
        )
        assert.deepEqual(await raw.readFile('/rom/lib/empty.py', { optional: true }), new Uint8Array())
    })

    it('quietly skips inaccessible ROMFS directories and keeps ordinary files', async () => {
        for (const unavailable of ['/rom', '/rom/lib']) {
            await raw.exec([
                '_rom_listdir=os.listdir',
                'def _rom_optional_listdir(p):',
                ` if p == '${unavailable}': raise OSError(13)`,
                ' return _rom_listdir(p)',
                'os.listdir=_rom_optional_listdir',
            ].join('\n'))
            try {
                const paths = []
                const collect = nodes => {
                    for (const node of nodes) {
                        paths.push(node.path)
                        if (node.content) { collect(node.content) }
                    }
                }
                collect(await raw.walkFs())
                assert.include(paths, '/normal.py')
                assert.isFalse(paths.some(path => path.includes('???')))
                assert.isFalse(paths.some(path => path.startsWith(`${unavailable}/`)))
            } finally {
                await raw.exec('os.listdir=_rom_listdir')
            }
        }
    })

    it('keeps ordinary filesystem and transport failures visible', async () => {
        await raw.exec([
            '_rom_listdir=os.listdir',
            'def _rom_failed_listdir(p):',
            " if p == '/': raise OSError(13)",
            ' return _rom_listdir(p)',
            'os.listdir=_rom_failed_listdir',
        ].join('\n'))
        try {
            await rejects(() => raw.walkFs(), /OSError/)
        } finally {
            await raw.exec('os.listdir=_rom_listdir')
        }
        const disconnected = new MpRawMode(null)
        disconnected.exec = async () => { throw new Error('Timeout') }
        await rejects(() => disconnected.readFile('/rom/lib/helper.py', { optional: true }), /Timeout/)
    })
})
