import { safeLine } from '../safe-text.js';
import { assertNoArgvSecret, writeDiag } from './remote-client.js';

const TOP_COMMANDS = [
  'server',
  'headless',
  'run',
  'import',
  'login',
  'env',
  'status',
  'attach',
  'accounts',
  'switch',
  'remove',
  'priority',
  'disable',
  'enable',
  'api',
  'alias',
  'service',
  'probe',
  'warmup',
  'threshold',
  'distribute',
  'route',
  'routes',
  'doctor',
  'logs',
  'tail',
  'completions',
  'keys',
  'agy',
  'drain',
  'workstation',
  'workstations',
  'update',
  'version',
  'help',
];

const GLOBAL_FLAGS = [
  '--url',
  '--json',
  '--color',
  '--help',
];

const COMMAND_FLAGS = {
  doctor: ['--url', '--json', '--skip-upstream', '--color'],
  logs: [
    '--url',
    '--model',
    '--account',
    '--status',
    '--client',
    '--provider',
    '--failover-only',
    '--failover-reason',
    '--min-ttft',
    '--min-latency',
    '--q',
    '--limit',
    '--since',
    '--no-follow',
    '--json',
    '--color',
  ],
  route: ['--url', '--json', '--model', '--provider', '--client', '--session', '--advisor', '--exclude'],
  keys: [
    '--url',
    '--json',
    '--max-rpm',
    '--max-concurrent',
    '--max-daily',
    '--max-monthly',
    '--allowed-models',
    '--allowed-providers',
    '--account-pool',
    '--preferred',
    '--fallback-mode',
    '--expires',
    '--allow-credential-relay',
  ],
  agy: ['--url', '--json', '--raw', '--out'],
  drain: ['--url', '--json', '--reason'],
  accounts: ['--url', '--json', '--accounts', '--value', '--family', '--reason'],
  workstation: ['--url', '--json', '--names', '--origin'],
  status: ['--url', '--json', '--color'],
};

const SUBCOMMANDS = {
  route: ['list', 'add', 'rm', 'rules', 'trace'],
  routes: ['list', 'add', 'rm', 'rules', 'trace'],
  keys: ['list', 'create', 'policy', 'permissions', 'rotate', 'delete'],
  agy: ['status', 'accounts', 'quota', 'export', 'enable', 'disable', 'pin', 'clear-quota', 'clear-health'],
  drain: ['status', 'set', 'unset', 'margin'],
  accounts: ['list', 'bulk'],
  workstation: ['status', 'sync-manifest'],
  workstations: ['status', 'sync-manifest'],
  service: ['install', 'uninstall', 'status', 'print'],
  completions: ['bash', 'zsh'],
};

/**
 * Generate a strictly static Bash completion script covering agent-lb, agentlb, and claude-lb.
 */
export function generateBashCompletion() {
  const cmds = TOP_COMMANDS.join(' ');
  const globalFlags = GLOBAL_FLAGS.join(' ');
  const logsFlags = COMMAND_FLAGS.logs.join(' ');
  const doctorFlags = COMMAND_FLAGS.doctor.join(' ');
  const routeFlags = COMMAND_FLAGS.route.join(' ');
  const keysFlags = COMMAND_FLAGS.keys.join(' ');
  const agyFlags = COMMAND_FLAGS.agy.join(' ');
  const drainFlags = COMMAND_FLAGS.drain.join(' ');
  const accountsFlags = COMMAND_FLAGS.accounts.join(' ');
  const workstationFlags = COMMAND_FLAGS.workstation.join(' ');
  const bulkActions = 'enable disable drain undrain reset-cb probe priority';

  return `# AgentLB static Bash completion
# Usage: source <(agent-lb completions bash)

_agent_lb_completions() {
  local cur prev cmd sub
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  cmd="\${COMP_WORDS[1]:-}"
  sub="\${COMP_WORDS[2]:-}"

  if [[ \${COMP_CWORD} -eq 1 ]]; then
    mapfile -t COMPREPLY < <(compgen -W "${cmds} ${globalFlags}" -- "\${cur}")
    return 0
  fi

  if [[ "\${prev}" == "--provider" ]]; then
    mapfile -t COMPREPLY < <(compgen -W "anthropic codex agy" -- "\${cur}")
    return 0
  fi

  if [[ "\${prev}" == "--fallback-mode" ]]; then
    mapfile -t COMPREPLY < <(compgen -W "explicit auto none" -- "\${cur}")
    return 0
  fi

  case "\${cmd}" in
    route|routes)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        mapfile -t COMPREPLY < <(compgen -W "${SUBCOMMANDS.route.join(' ')}" -- "\${cur}")
      else
        mapfile -t COMPREPLY < <(compgen -W "${routeFlags}" -- "\${cur}")
      fi
      ;;
    keys)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        mapfile -t COMPREPLY < <(compgen -W "${SUBCOMMANDS.keys.join(' ')}" -- "\${cur}")
      else
        mapfile -t COMPREPLY < <(compgen -W "${keysFlags}" -- "\${cur}")
      fi
      ;;
    agy)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        mapfile -t COMPREPLY < <(compgen -W "${SUBCOMMANDS.agy.join(' ')}" -- "\${cur}")
      else
        mapfile -t COMPREPLY < <(compgen -W "${agyFlags}" -- "\${cur}")
      fi
      ;;
    drain)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        mapfile -t COMPREPLY < <(compgen -W "${SUBCOMMANDS.drain.join(' ')}" -- "\${cur}")
      else
        mapfile -t COMPREPLY < <(compgen -W "${drainFlags}" -- "\${cur}")
      fi
      ;;
    accounts)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        mapfile -t COMPREPLY < <(compgen -W "${SUBCOMMANDS.accounts.join(' ')}" -- "\${cur}")
      elif [[ "\${sub}" == "bulk" && \${COMP_CWORD} -eq 3 ]]; then
        mapfile -t COMPREPLY < <(compgen -W "${bulkActions}" -- "\${cur}")
      else
        mapfile -t COMPREPLY < <(compgen -W "${accountsFlags}" -- "\${cur}")
      fi
      ;;
    workstation|workstations)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        mapfile -t COMPREPLY < <(compgen -W "${SUBCOMMANDS.workstation.join(' ')}" -- "\${cur}")
      else
        mapfile -t COMPREPLY < <(compgen -W "${workstationFlags}" -- "\${cur}")
      fi
      ;;
    service)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        mapfile -t COMPREPLY < <(compgen -W "${SUBCOMMANDS.service.join(' ')}" -- "\${cur}")
      else
        mapfile -t COMPREPLY < <(compgen -W "${globalFlags}" -- "\${cur}")
      fi
      ;;
    completions)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        mapfile -t COMPREPLY < <(compgen -W "${SUBCOMMANDS.completions.join(' ')}" -- "\${cur}")
      fi
      ;;
    doctor)
      mapfile -t COMPREPLY < <(compgen -W "${doctorFlags}" -- "\${cur}")
      ;;
    logs|tail)
      mapfile -t COMPREPLY < <(compgen -W "${logsFlags}" -- "\${cur}")
      ;;
    *)
      mapfile -t COMPREPLY < <(compgen -W "${globalFlags}" -- "\${cur}")
      ;;
  esac
}

complete -F _agent_lb_completions agent-lb agentlb claude-lb
`;
}

/**
 * Generate a strictly static Zsh completion script covering agent-lb, agentlb, and claude-lb.
 */
export function generateZshCompletion() {
  const topList = TOP_COMMANDS.map((c) => `'${c}:${c} command'`).join('\n    ');
  const routeSubs = SUBCOMMANDS.route.map((c) => `'${c}'`).join(' ');
  const keysSubs = SUBCOMMANDS.keys.map((c) => `'${c}'`).join(' ');
  const agySubs = SUBCOMMANDS.agy.map((c) => `'${c}'`).join(' ');
  const drainSubs = SUBCOMMANDS.drain.map((c) => `'${c}'`).join(' ');
  const accountsSubs = SUBCOMMANDS.accounts.map((c) => `'${c}'`).join(' ');
  const workstationSubs = SUBCOMMANDS.workstation.map((c) => `'${c}'`).join(' ');
  const serviceSubs = SUBCOMMANDS.service.map((c) => `'${c}'`).join(' ');
  const completionsSubs = SUBCOMMANDS.completions.map((c) => `'${c}'`).join(' ');

  return `#compdef agent-lb agentlb claude-lb
# AgentLB static Zsh completion
# Usage: agent-lb completions zsh > "\${fpath[1]}/_agent-lb"

_agent_lb() {
  local -a commands subcommands
  commands=(
    ${topList}
  )

  _arguments -C \\
    '1:command:->cmd' \\
    '*::arg:->args'

  case "$state" in
    cmd)
      _describe -t commands 'agent-lb commands' commands
      ;;
    args)
      case "$words[1]" in
        route|routes)
          _arguments \\
            '1:subcommand:(${routeSubs})' \\
            '--url[Remote server URL]:url:' \\
            '--json[Output pure JSON]' \\
            '--model[Model name]:model:' \\
            '--provider[Provider name]:provider:(anthropic codex agy)' \\
            '--client[Client key name]:client:' \\
            '--session[Session id]:session:' \\
            '--advisor[Advisor model]:advisor:' \\
            '--exclude[Comma-separated excluded accounts]:accounts:'
          ;;
        keys)
          _arguments \\
            '1:subcommand:(${keysSubs})' \\
            '--url[Remote server URL]:url:' \\
            '--json[Output pure JSON]' \\
            '--max-rpm[Max requests per minute]:rpm:' \\
            '--max-concurrent[Max concurrent streams]:count:' \\
            '--max-daily[Max daily tokens]:tokens:' \\
            '--max-monthly[Max monthly tokens]:tokens:' \\
            '--allowed-models[Allowed model globs]:models:' \\
            '--allowed-providers[Allowed providers]:providers:' \\
            '--account-pool[Account pool list]:accounts:' \\
            '--preferred[Preferred accounts]:accounts:' \\
            '--fallback-mode[Fallback mode]:mode:(explicit auto none)' \\
            '--expires[ISO expiry timestamp]:iso:' \\
            '--allow-credential-relay[Explicitly allow credential relay]'
          ;;
        agy)
          _arguments \\
            '1:subcommand:(${agySubs})' \\
            '--url[Remote server URL]:url:' \\
            '--json[Output pure JSON]' \\
            '--raw[Print only raw refresh_token (for export)]' \\
            '--out[Write exported credentials to file with mode 0600]:file:_files'
          ;;
        drain)
          _arguments \\
            '1:subcommand:(${drainSubs})' \\
            '--url[Remote server URL]:url:' \\
            '--json[Output pure JSON]' \\
            '--reason[Drain reason]:reason:'
          ;;
        accounts)
          _arguments \\
            '1:subcommand:(${accountsSubs})' \\
            '--url[Remote server URL]:url:' \\
            '--json[Output pure JSON]' \\
            '--accounts[Comma-separated account identifiers]:accounts:' \\
            '--value[Priority integer value]:value:' \\
            '--family[Circuit breaker family]:family:' \\
            '--reason[Drain reason]:reason:'
          ;;
        workstation|workstations)
          _arguments \\
            '1:subcommand:(${workstationSubs})' \\
            '--url[Remote server URL]:url:' \\
            '--json[Output pure JSON]' \\
            '--names[Comma-separated station names]:names:' \\
            '--origin[Public server origin URL]:origin:'
          ;;
        service)
          _arguments '1:subcommand:(${serviceSubs})' '--json[Output pure JSON]'
          ;;
        completions)
          _arguments '1:shell:(${completionsSubs})'
          ;;
        doctor)
          _arguments \\
            '--url[Remote server URL]:url:' \\
            '--json[Output pure JSON]' \\
            '--skip-upstream[Skip upstream reachability check]' \\
            '--color[Colorized output]'
          ;;
        logs|tail)
          _arguments \\
            '--url[Remote server URL]:url:' \\
            '--model[Filter by model substring]:model:' \\
            '--account[Filter by account substring]:account:' \\
            '--status[Filter by HTTP status or class]:status:' \\
            '--client[Filter by client name]:client:' \\
            '--provider[Filter by provider]:provider:(anthropic codex agy)' \\
            '--failover-only[Only show failover events]' \\
            '--failover-reason[Filter by failover reason]:reason:' \\
            '--min-ttft[Minimum TTFT in ms]:ms:' \\
            '--min-latency[Minimum duration in ms]:ms:' \\
            '--q[Free-text filter]:query:' \\
            '--limit[Maximum snapshot records]:limit:' \\
            '--since[Start after event id]:id:' \\
            '--no-follow[Print snapshot and exit]' \\
            '--json[Output NDJSON]' \\
            '--color[Colorized output]'
          ;;
        *)
          _arguments '--url[Remote server URL]:url:' '--json[Output pure JSON]' '--color[Colorized output]'
          ;;
      esac
      ;;
  esac
}

compdef _agent_lb agent-lb agentlb claude-lb
`;
}

/** CLI command entrypoint for `agent-lb completions <bash|zsh>`. */
export function completionsCommand(argv = [], deps = {}) {
  const io = deps.io || process;
  try {
    assertNoArgvSecret(argv);
    const list = Array.isArray(argv) ? argv : [];
    const target = list.find((a) => typeof a === 'string' && !a.startsWith('-'));
    const normalized = String(target || '').trim().toLowerCase();
    if (normalized === 'bash') {
      io.stdout.write(generateBashCompletion());
      return 0;
    }
    if (normalized === 'zsh') {
      io.stdout.write(generateZshCompletion());
      return 0;
    }
    writeDiag(
      `Usage: agent-lb completions <bash|zsh>${target ? ` (unsupported shell: ${safeLine(target, 32)})` : ''}`,
      io,
    );
    return 1;
  } catch (err) {
    writeDiag(`[AgentLB] completions failed: ${safeLine(err?.message || String(err), 200)}`, io);
    return 1;
  }
}
