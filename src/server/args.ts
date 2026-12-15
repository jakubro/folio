/** Command-line arguments and each command's help: serve a folder, check its health, serve an editor, speak MCP. */

import fs from 'node:fs'
import { parseArgs } from 'node:util'
import { codeOf, messageOf } from '../checks.ts'

export const DEFAULT_PORT = 8640
const COMMANDS = ['check', 'lsp', 'mcp'] as const
const ADDRESS_RE = /^[a-z][a-z\d+.-]*:\/\/|^[^/]*:\d+(?:\/|$)/i
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]']

type Command = 'serve' | (typeof COMMANDS)[number]

export type Options =
  | {
      command: 'serve'
      folder: string
      port: number
      portGiven?: true
      sockets?: string[]
      components?: string[]
      verbose?: true
    }
  | {
      command: 'check' | 'lsp'
      folder: string
      port: number
      portGiven?: true
      socket?: string
      components?: string[]
    }
  | { command: 'mcp'; port: number; portGiven?: true; socket?: string }
  | { command: 'help'; topic: Command }
  | { command: 'version' }

export interface Help {
  title: string
  sections: { title: string; rows: [string, string][] | string[] }[]
}

const USAGE: Record<Command, string> = {
  serve: 'folio [FOLDER] [--port N] [--socket PATH]... [--components PATH]... [--verbose]',
  check: 'folio check [FOLDER] [--port N | --socket PATH] [--components PATH]...',
  lsp: 'folio lsp [FOLDER] [--components PATH]...',
  mcp: 'folio mcp [FOLIO | --port N | --socket PATH]',
}

const HELP_ROW: [string, string] = ['-h, --help', 'Show this help']

export const HELP: Record<Command, Help> = {
  serve: {
    title: 'Folio - a live view of a folder of markdown and data',
    sections: [
      { title: 'Usage', rows: Object.values(USAGE) },
      {
        title: 'Commands',
        rows: [
          ['(none)', 'Serve FOLDER in the browser, at http://localhost:PORT/'],
          ['check', "Print the folder's health, and fail when a problem is an error"],
          ['lsp', "Serve an editor the folder's links, includes and health"],
          ['mcp', 'Answer an agent from the Folio serving a folder'],
        ],
      },
      {
        title: 'Arguments',
        rows: [['FOLDER', 'The folder to serve (default: the current folder)']],
      },
      {
        title: 'Options',
        rows: [
          [
            '-p, --port N',
            `The port, 1 to 65535 (default: ${DEFAULT_PORT}, or the next free one above it unless FOLDER is served on one taken)`,
          ],
          ['--socket PATH', 'Also serve on a unix socket; give it again for several'],
          [
            '--components PATH',
            'Draw component fences with the scripts in PATH, a folder inside or outside FOLDER; give it again for several, a name drawn from the first holding it',
          ],
          ['--verbose', 'Print every request and update, not only pages opened and problems'],
          ['--version', "Print Folio's version"],
          ['-h, --help', "Show this help; folio COMMAND --help shows a command's"],
        ],
      },
      {
        title: 'Exit codes',
        rows: [
          [
            '1',
            'The port given or a socket is taken, FOLDER is already served, or no port is free',
          ],
          [
            '2',
            'The arguments are wrong, FOLDER is not a folder, or a components folder is not a folder',
          ],
        ],
      },
      {
        title: 'Examples',
        rows: [
          'folio ~/notes',
          'folio ~/notes --port 9000',
          'folio ~/notes --components ~/notes/components',
          'folio check ~/notes',
        ],
      },
    ],
  },
  check: {
    title: "folio check - print a folder's health, one problem a line",
    sections: [
      { title: 'Usage', rows: [USAGE.check] },
      {
        title: 'Arguments',
        rows: [['FOLDER', 'The folder to check (default: the current folder)']],
      },
      {
        title: 'Options',
        rows: [
          [
            '-p, --port N',
            `Ask the Folio serving FOLDER on this port (default: wherever a Folio serving FOLDER serves, else ${DEFAULT_PORT})`,
          ],
          ['--socket PATH', 'Ask the Folio serving FOLDER on this unix socket'],
          [
            '--components PATH',
            'With no Folio serving FOLDER, check component fences against the scripts in PATH, a folder inside or outside FOLDER; give it again for several',
          ],
          HELP_ROW,
        ],
      },
      {
        title: 'Exit codes',
        rows: [
          ['0', 'No problem is an error'],
          ['1', 'A problem is an error'],
          [
            '2',
            'No health could be worked out, the arguments are wrong, or a components folder is not a folder',
          ],
        ],
      },
      {
        title: 'Examples',
        rows: ['folio check', 'folio check ~/notes --socket /run/folio.sock'],
      },
    ],
  },
  lsp: {
    title: 'folio lsp - a language server for editors, on standard input and output',
    sections: [
      { title: 'Usage', rows: [USAGE.lsp] },
      {
        title: 'Arguments',
        rows: [
          ['FOLDER', 'The folder whose markdown the editor opens (default: the current folder)'],
        ],
      },
      {
        title: 'Options',
        rows: [
          [
            '--components PATH',
            'Check component fences against the scripts in PATH, a folder inside FOLDER; give it again for several',
          ],
          HELP_ROW,
        ],
      },
      {
        title: 'Exit codes',
        rows: [
          ['0', 'The editor closed the connection'],
          [
            '2',
            'The arguments are wrong, FOLDER is not a folder, or a components folder is not a folder inside it',
          ],
        ],
      },
      { title: 'Examples', rows: ['folio lsp ~/notes'] },
    ],
  },
  mcp: {
    title: 'folio mcp - an MCP server on standard input and output, reading a running Folio',
    sections: [
      { title: 'Usage', rows: [USAGE.mcp] },
      {
        title: 'Arguments',
        rows: [
          [
            'FOLIO',
            `The Folio to read: its address, such as localhost:8641, or a unix socket it serves on (default: the Folio serving the nearest folder at or above one of the agent's roots, or the current folder, else ${DEFAULT_PORT})`,
          ],
        ],
      },
      {
        title: 'Options',
        rows: [
          ['-p, --port N', 'Read the Folio on this port'],
          ['--socket PATH', 'Read the Folio on this unix socket'],
          HELP_ROW,
        ],
      },
      {
        title: 'Exit codes',
        rows: [
          ['0', 'The agent closed the connection'],
          ['2', 'The arguments are wrong'],
        ],
      },
      {
        title: 'Examples',
        rows: [
          '{ "mcpServers": { "folio": { "command": "folio", "args": ["mcp"] } } }',
          'folio mcp localhost:8641',
          'folio mcp /run/folio.sock',
        ],
      },
    ],
  },
}

export function parseOptions(argv: string[]): Options {
  const command: Command = COMMANDS.find(name => name === argv[0]) ?? 'serve'
  const { values, positionals } = parsed(command === 'serve' ? argv : argv.slice(1), command)

  if (values.help) {
    return { command: 'help', topic: command }
  }

  if (values.version) {
    return { command: 'version' }
  }

  if (values.verbose && command !== 'serve') {
    throw new Error(
      `folio ${command} takes no --verbose: it prints no requests.\n${usage(command)}`,
    )
  }

  if (positionals.length > 1) {
    throw new Error(
      `Expected one ${command === 'mcp' ? 'Folio' : 'folder'}, got ${positionals.length}.\n${usage(command)}`,
    )
  }

  const port = values.port === undefined ? DEFAULT_PORT : Number(values.port)

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: ${values.port}.\n${usage(command)}`)
  }

  const sockets = [values.socket ?? []].flat()

  if (sockets.includes('')) {
    throw new Error(`A socket needs a path.\n${usage(command)}`)
  }

  const components = values.components ?? []

  if (components.includes('')) {
    throw new Error(`A components folder needs a path.\n${usage(command)}`)
  }

  if (command === 'mcp' && components.length > 0) {
    throw new Error(
      `folio mcp takes no --components: the Folio it reads draws with its own.\n${usage(command)}`,
    )
  }

  if (command === 'serve') {
    return {
      command,
      folder: positionals[0] ?? '.',
      port,
      ...(values.port !== undefined && { portGiven: true as const }),
      ...(sockets.length > 0 && { sockets }),
      ...(components.length > 0 && { components }),
      ...(values.verbose && { verbose: true as const }),
    }
  }

  if (sockets.length > 1) {
    throw new Error(`folio ${command} reads one Folio, on one socket.\n${usage(command)}`)
  }

  if (command !== 'lsp' && sockets.length > 0 && values.port !== undefined) {
    throw new Error(
      `folio ${command} reads one Folio, on a port or a socket, not both.\n${usage(command)}`,
    )
  }

  const reach = {
    port,
    ...(values.port !== undefined && { portGiven: true as const }),
    ...(sockets.length > 0 && { socket: sockets[0] }),
  }

  if (command !== 'mcp') {
    return {
      command,
      folder: positionals[0] ?? '.',
      ...reach,
      ...(components.length > 0 && { components }),
    }
  }

  // The plugin passes its setting as the argument, an empty one while the setting is unset.
  if (!positionals[0]) {
    return { command, ...reach }
  }

  if (values.port !== undefined || sockets.length > 0) {
    throw new Error(`folio mcp reads one Folio, named once.\n${usage(command)}`)
  }

  return { command, ...folioAt(positionals[0]) }
}

function parsed(args: string[], command: Command) {
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        port: { type: 'string', short: 'p' },
        socket: { type: 'string', multiple: true },
        components: { type: 'string', multiple: true },
        verbose: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean' },
      },
    })
  } catch (error) {
    const code = codeOf(error)
    const message = messageOf(error)
    const option = /'([^']+)'/.exec(message)?.[1]
    const name = option
      ?.replace(/ <value>$/, '')
      .split(', ')
      .pop()
    const said =
      code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION'
        ? `Unknown option ${option}.`
        : code !== 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE'
          ? message
          : message.endsWith('does not take an argument')
            ? `${name} takes no value.`
            : `${name} needs a value.`
    throw new Error(`${said}\n${usage(command)}`)
  }
}

function folioAt(written: string): { port: number; portGiven?: true; socket?: string } {
  if (fs.existsSync(written) && fs.statSync(written).isDirectory()) {
    throw new Error(`folio mcp takes no folder: it reads the Folio serving one.\n${usage('mcp')}`)
  }

  if (!ADDRESS_RE.test(written)) {
    return { port: DEFAULT_PORT, socket: written }
  }

  const url = URL.parse(written.includes('://') ? written : `http://${written}`)

  if (url?.protocol !== 'http:' || !LOCAL_HOSTS.includes(url.hostname)) {
    throw new Error(
      `Not a Folio's address: ${written}. Folio answers http on localhost only.\n${usage('mcp')}`,
    )
  }

  const port = url.port === '' ? 80 : Number(url.port)

  if (port < 1) {
    throw new Error(`Invalid port: ${url.port}.\n${usage('mcp')}`)
  }

  return { port, portGiven: true }
}

function usage(command: Command): string {
  return `Usage: ${USAGE[command]}\n       folio ${command === 'serve' ? '' : `${command} `}--help for more`
}
