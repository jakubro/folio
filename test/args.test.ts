/** The command line: defaults, options and refusals of serving, mcp, check and lsp. */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { parseOptions } from '../src/server/args.ts'

const MCP_USAGE =
  'Usage: folio mcp [FOLIO | --port N | --socket PATH]\n       folio mcp --help for more'

function refusal(args: string[]): string[] {
  try {
    parseOptions(args)
  } catch (error) {
    return (error as Error).message.split('\n')
  }

  return []
}

function refuses(args: string[], named: string[], usage: string): void {
  const [first = '', second = ''] = refusal(args)

  assert.deepEqual(
    [named.filter(subject => !first.includes(subject)), second.startsWith(`Usage: ${usage} `)],
    [[], true],
    args.join(' '),
  )
}

test('defaults to the current folder and port 8640', () => {
  assert.deepEqual(parseOptions([]), { command: 'serve', folder: '.', port: 8640 })
})

test('takes a folder and a port, marking the port as given', () => {
  assert.deepEqual(parseOptions(['notes', '--port', '9001']), {
    command: 'serve',
    folder: 'notes',
    port: 9001,
    portGiven: true,
  })
  assert.deepEqual(parseOptions(['notes', '-p', '8640']), {
    command: 'serve',
    folder: 'notes',
    port: 8640,
    portGiven: true,
  })
})

test('takes a socket to serve on, besides the port', () => {
  assert.deepEqual(parseOptions(['notes', '--socket', '/run/a.sock', '--socket', '/run/b.sock']), {
    command: 'serve',
    folder: 'notes',
    port: 8640,
    sockets: ['/run/a.sock', '/run/b.sock'],
  })
  assert.throws(() => parseOptions(['mcp', '--socket', '/a', '--socket', '/b']), /one socket/)
})

test('mcp reads the Folio on a port or a socket, and takes no folder', () => {
  assert.deepEqual(parseOptions(['mcp', '--socket', '/run/folio.sock']), {
    command: 'mcp',
    port: 8640,
    socket: '/run/folio.sock',
  })
  assert.deepEqual(parseOptions(['mcp', '-p', '9001']), {
    command: 'mcp',
    port: 9001,
    portGiven: true,
  })
  assert.deepEqual(parseOptions(['mcp']), { command: 'mcp', port: 8640 })
  assert.throws(() => parseOptions(['mcp', import.meta.dirname]), {
    message: `folio mcp takes no folder: it reads the Folio serving one.\n${MCP_USAGE}`,
  })
  assert.deepEqual(parseOptions(['./mcp']), { command: 'serve', folder: './mcp', port: 8640 })
})

test("mcp takes the Folio to read as its address on this machine or a socket's path, an empty one as none", () => {
  for (const written of [
    'localhost:9001',
    'http://localhost:9001/',
    '127.0.0.1:9001',
    'http://[::1]:9001/notes/plan.md',
  ]) {
    assert.deepEqual(
      parseOptions(['mcp', written]),
      { command: 'mcp', port: 9001, portGiven: true },
      written,
    )
  }

  assert.deepEqual(parseOptions(['mcp', 'http://localhost/']), {
    command: 'mcp',
    port: 80,
    portGiven: true,
  })
  assert.deepEqual(parseOptions(['mcp', '/run/folio.sock']), {
    command: 'mcp',
    port: 8640,
    socket: '/run/folio.sock',
  })
  assert.deepEqual(parseOptions(['mcp', 'folio.sock']), {
    command: 'mcp',
    port: 8640,
    socket: 'folio.sock',
  })
  assert.deepEqual(parseOptions(['mcp', '']), { command: 'mcp', port: 8640 })
  assert.deepEqual(parseOptions(['mcp', '', '--socket', '/s']), {
    command: 'mcp',
    port: 8640,
    socket: '/s',
  })

  for (const written of ['https://localhost:9001/', 'example.com:8640', 'http://10.0.0.2:8640/']) {
    refuses(['mcp', written], [written, 'localhost'], 'folio mcp')
  }

  refuses(['mcp', 'localhost:0'], ['port: 0'], 'folio mcp')

  for (const twice of [
    ['localhost:9001', '--port', '9002'],
    ['/a.sock', '--socket', '/b.sock'],
  ]) {
    refuses(['mcp', ...twice], ['one Folio'], 'folio mcp')
  }

  refuses(['mcp', 'a.sock', 'b.sock'], ['one Folio', '2'], 'folio mcp')
})

test('check and lsp take a folder as serving does', () => {
  assert.deepEqual(parseOptions(['check', 'notes']), {
    command: 'check',
    folder: 'notes',
    port: 8640,
  })
  assert.deepEqual(parseOptions(['lsp']), { command: 'lsp', folder: '.', port: 8640 })
  assert.deepEqual(parseOptions(['check', 'notes', '--port', '9001']), {
    command: 'check',
    folder: 'notes',
    port: 9001,
    portGiven: true,
  })
})

test('check and mcp read one Folio, on a port or a socket, never both', () => {
  assert.throws(() => parseOptions(['check', '--port', '9001', '--socket', '/s']), /not both/)
  assert.throws(() => parseOptions(['mcp', '-p', '9001', '--socket', '/s']), /not both/)
  assert.deepEqual(parseOptions(['check', '--socket', '/s']), {
    command: 'check',
    folder: '.',
    port: 8640,
    socket: '/s',
  })
})

test("asks for help, a command's help or the version, and takes --verbose when serving only", () => {
  assert.deepEqual(parseOptions(['--help']), { command: 'help', topic: 'serve' })
  assert.deepEqual(parseOptions(['-h']), { command: 'help', topic: 'serve' })
  assert.deepEqual(parseOptions(['check', '--help']), { command: 'help', topic: 'check' })
  assert.deepEqual(parseOptions(['lsp', '-h']), { command: 'help', topic: 'lsp' })
  assert.deepEqual(parseOptions(['mcp', '--help']), { command: 'help', topic: 'mcp' })
  assert.deepEqual(parseOptions(['--version']), { command: 'version' })
  assert.deepEqual(parseOptions(['notes', '--verbose']), {
    command: 'serve',
    folder: 'notes',
    port: 8640,
    verbose: true,
  })
  assert.throws(() => parseOptions(['check', '--verbose']), /takes no --verbose/)
})

test('refuses a port out of range, a second folder, an unknown option, a missing value and a value where none is taken: one line naming it, then the usage of the command asked for', () => {
  const refusals: [args: string[], named: string, usage: string][] = [
    [['--port', '0'], 'port: 0', 'folio [FOLDER]'],
    [['--port', '65536'], 'port: 65536', 'folio [FOLDER]'],
    [['--port', '80a'], 'port: 80a', 'folio [FOLDER]'],
    [['--port', '1.5'], 'port: 1.5', 'folio [FOLDER]'],
    [['a', 'b'], 'folder', 'folio [FOLDER]'],
    [['--prot', '9000'], '--prot', 'folio [FOLDER]'],
    [['check', '--port'], '--port', 'folio check'],
    [['--verbose=1'], '--verbose', 'folio [FOLDER]'],
    [['check', '--help=x'], '--help', 'folio check'],
  ]

  assert.equal(refusal(['--prot', '9000'])[0], 'Unknown option --prot.')

  for (const [args, named, usage] of refusals) {
    refuses(args, [named], usage)
  }
})

test('takes components folders to serve, check and edit with, refusing them to mcp', () => {
  assert.deepEqual(parseOptions(['notes', '--components', 'a', '--components', 'b']), {
    command: 'serve',
    folder: 'notes',
    port: 8640,
    components: ['a', 'b'],
  })
  assert.deepEqual(parseOptions(['check', 'notes', '--components', 'a']), {
    command: 'check',
    folder: 'notes',
    port: 8640,
    components: ['a'],
  })
  assert.deepEqual(parseOptions(['lsp', '--components', 'a']), {
    command: 'lsp',
    folder: '.',
    port: 8640,
    components: ['a'],
  })
  assert.match(refusal(['--components', ''])[0] ?? '', /components folder\b.*\bpath\b/)
  refuses(['mcp', '--components', 'a'], ['--components'], 'folio mcp')
})
