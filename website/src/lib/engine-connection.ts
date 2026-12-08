// One owner for the page's socket, readiness barrier and retry/deadline timer.
export type AcquisitionPhase = 'released' | 'connecting' | 'queued' | 'initializing' |
  'synchronizing' | 'ready' | 'reconnecting' | 'unavailable';

interface RestorePosition {
  fen: string;
  moves: string[];
  positionFen: string;
  ownBook: boolean;
}

interface ConnectionOptions {
  open: () => WebSocket;
  wantsRecovery: () => boolean;
  position: () => RestorePosition;
  nextRequest: () => number;
  onPhase: (phase: AcquisitionPhase, queuePosition?: number) => void;
  onSearchMessage: (data: ReturnType<typeof JSON.parse>) => void;
}

const RETRY_DELAYS = [1000, 3000, 8000];
const ACQUISITION_TIMEOUT = 20_000;

export class EngineConnection {
  phase: AcquisitionPhase = 'released';
  private socket: WebSocket | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private retries = 0;
  private usableSince = 0;
  private assignment?: { sessionId: string; generation: number };
  private restoring?: { sessionId: string; generation: number; requestId: number; target: RestorePosition };

  constructor(private readonly options: ConnectionOptions) {}

  get readySocket() {
    return this.phase === 'ready' && this.socket?.readyState === 1 ? this.socket : null;
  }

  private transition(phase: AcquisitionPhase, queuePosition?: number) {
    this.phase = phase;
    this.options.onPhase(phase, queuePosition);
  }

  private cancelTimer() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private after(delay: number, operation: () => void) {
    this.cancelTimer();
    const timer = setTimeout(() => {
      if (this.timer !== timer) return;
      this.timer = undefined;
      operation();
    }, delay);
    this.timer = timer;
  }

  private retire() {
    this.cancelTimer();
    const socket = this.socket;
    this.socket = null;
    this.assignment = undefined;
    this.restoring = undefined;
    if (socket && socket.readyState < 2) socket.close();
  }

  release() {
    this.retire();
    this.retries = 0;
    this.transition('released');
  }

  restart() {
    this.retire();
    this.retries = 0;
    this.connect();
  }

  interrupted(retryable: boolean) {
    // Rapid failures immediately after a handshake share one retry budget.
    if (this.phase === 'ready' && performance.now() - this.usableSince >= 30_000) this.retries = 0;
    this.retire();
    if (!retryable || !this.options.wantsRecovery() || this.retries >= RETRY_DELAYS.length) {
      this.transition('unavailable');
      return;
    }
    const delay = RETRY_DELAYS[this.retries++];
    this.transition('reconnecting');
    this.after(delay, () => this.connect());
  }

  private synchronize(sessionId: string, generation: number) {
    const socket = this.socket;
    if (!socket) return;
    const target = this.options.position();
    const requestId = this.options.nextRequest();
    this.restoring = { target, requestId, sessionId, generation };
    this.transition('synchronizing');
    this.after(ACQUISITION_TIMEOUT, () => this.interrupted(true));
    socket.send(JSON.stringify({ type: 'setoption', name: 'OwnBook', value: target.ownBook }));
    socket.send(JSON.stringify({ type: 'position', requestId, fen: target.fen, moves: target.moves }));
  }

  connect() {
    if (this.socket || this.timer !== undefined) return;
    this.transition('connecting');
    let socket: WebSocket;
    try {
      socket = this.options.open();
    } catch {
      this.interrupted(false);
      return;
    }
    this.socket = socket;
    this.after(ACQUISITION_TIMEOUT, () => this.interrupted(true));
    socket.onopen = () => {
      if (this.socket === socket && this.phase === 'connecting') {
        this.after(ACQUISITION_TIMEOUT, () => this.interrupted(true));
      }
    };
    // Browsers report an error followed by close and hide HTTP upgrade status.
    // Only close classifies the failure. The deadline covers a missing close.
    socket.onclose = event => {
      if (this.socket !== socket) return;
      this.interrupted([1001, 1005, 1006, 1011, 1012, 4001].includes(event.code));
    };
    socket.onmessage = event => {
      if (this.socket !== socket) return;
      let data;
      try { data = JSON.parse(event.data); } catch { this.interrupted(false); return; }
      if (!data || typeof data.type !== 'string') { this.interrupted(false); return; }
      if (data.type === 'queued' && (this.phase === 'connecting' || this.phase === 'queued')) {
        this.cancelTimer();
        this.transition('queued', data.position);
      } else if (data.type === 'initializing') {
        if (typeof data.sessionId !== 'string' || !Number.isSafeInteger(data.sessionGeneration)) {
          this.interrupted(false);
          return;
        }
        if (this.assignment && (data.sessionId !== this.assignment.sessionId ||
            data.sessionGeneration <= this.assignment.generation)) return;
        this.assignment = { sessionId: data.sessionId, generation: data.sessionGeneration };
        this.restoring = undefined;
        this.transition('initializing');
        this.after(ACQUISITION_TIMEOUT, () => this.interrupted(true));
      } else if (data.type === 'ready' && this.phase === 'initializing' &&
          this.assignment?.sessionId === data.sessionId && this.assignment?.generation === data.sessionGeneration) {
        this.synchronize(data.sessionId, data.sessionGeneration);
      } else if (data.type === 'position-ready') {
        const sync = this.restoring;
        if (!sync || data.requestId !== sync.requestId || data.sessionId !== sync.sessionId ||
            data.sessionGeneration !== sync.generation) return;
        if (data.positionFen !== sync.target.positionFen) { this.interrupted(false); return; }
        const current = this.options.position();
        if (current.fen !== sync.target.fen || current.ownBook !== sync.target.ownBook ||
            current.moves.join(' ') !== sync.target.moves.join(' ')) {
          this.synchronize(sync.sessionId, sync.generation);
          return;
        }
        this.restoring = undefined;
        this.cancelTimer();
        this.usableSince = performance.now();
        this.transition('ready');
      } else if (data.type === 'session_expired' || data.code === 'ENGINE_LOST') {
        this.interrupted(true);
      } else if (data.type === 'released') {
        this.release();
      } else if (data.type === 'error' && data.code === 'UNSUPPORTED_OPERATION') {
        this.options.onSearchMessage(data);
      } else if (data.type === 'error' && (this.phase !== 'ready' || data.code === 'ENGINE_INIT_FAILED')) {
        this.interrupted(false);
      } else if (this.phase === 'ready') {
        this.options.onSearchMessage(data);
      }
    };
  }
}
