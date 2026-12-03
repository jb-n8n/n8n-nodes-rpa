// The resumable data channel of rpa-control/1 (docs/reference/rpa-control-protocol.md, Resumable data channel): the
// names, frame layout, limits and error codes RPA Control needs to agree a channel, route a resume and keep a dropped
// channel's record. RPA Control relays the channel's frames without reading them, so it has no frame codec.
//
// Copies of this contract exist on purpose: this one (RPA Control, Node), the engine's
// (packages/engine/src/desktop/resumable.ts, published alone) and the RPA Supervisor's
// (desktop/runner/src/Rpa.Supervisor.Core/Control/ResumableFrames.cs: C#). Each checks itself against
// protocol/fixtures/resume. A change goes to the document, the fixtures and all copies together. Zero dependencies.

/** The feature token: a machine lists it in its heartbeat, a worker in X-RPA-Features, RPA Control in channelFeatures. */
export const RESUME_FEATURE = 'resumable-channel';

/** On the worker's connect request: the features the worker supports, comma separated. */
export const RESUME_HEADERS = Object.freeze({ features: 'X-RPA-Features' });

/** The query parameter of the worker leg that resumes a channel: resume=<channel id>. */
export const RESUME_QUERY = Object.freeze({ resume: 'resume' });

/** What RPA Control adds to `open` (to the machine) and `ready` (to the worker) for a channel it agreed. */
export const RESUME_FIELDS = Object.freeze({ channelFeatures: 'channelFeatures', channelSecret: 'channelSecret' });

/** The channel secret is a secret of this kind (limits.mjs CONTROL_SECRET_PREFIXES). Never stored, never logged. */
export const RESUME_SECRET_KIND = 'channelSecret';

/** The first byte of every frame on a resumable channel. */
export const RESUME_FRAME_KINDS = Object.freeze({ data: 1, ack: 2, resume: 3, resumed: 4, noresume: 5, end: 6, refuse: 7 });

/** The size of each frame (data: its header; refuse has a code of 1 to 64 bytes after its kind). */
export const RESUME_FRAME_BYTES = Object.freeze({ data: 10, ack: 5, resume: 55, resumed: 5, noresume: 1, end: 1 });

/** The flags byte of a data frame: bit 0 says the message it carries is text. */
export const RESUME_DATA_FLAGS = Object.freeze({ text: 1 });

export const RESUME_LIMITS = Object.freeze({
  /** A frame is one data channel message (limits.mjs maxDataMessageBytes), its header included. */
  maxFrameBytes: 75_497_472,
  /** Sequence numbers and acks are unsigned 32-bit; seq counts from 1. */
  maxSeq: 4_294_967_295,
  /** What one side keeps until the other acknowledges it (file answers included); over it the channel gives up resume. */
  maxUnackedBytesPerChannel: 83_886_080,
  /** The engine's budget per process: kept frames plus bytes queued on its sockets, with write backpressure. */
  engineBudgetBytes: 268_435_456,
  /** Received and not yet acknowledged: from this many bytes an ack is due at once, and otherwise within ackDelayMs. */
  ackAfterBytes: 1_048_576,
  ackDelayMs: 1_000,
  /**
   * The window is the runner's hold on the run, not a time from the drop: the run's lease counted from the last
   * message of the run delivered to the runner or answered by it (the machine decides, by its run watch). Before
   * run.begin names a lease, the window ends this long after open (also the default lease through RPA Control).
   */
  defaultResumeWindowMs: 60_000,
  /** The runner's longest lease (so the longest window), and the longest RPA Control keeps a dropped channel's record. */
  maxResumeWindowMs: 600_000,
  /** The engine's resume attempts back off with full jitter between these. */
  resumeBackoffInitialMs: 500,
  resumeBackoffMaxMs: 5_000,
});

/**
 * The error codes this feature adds. frame: sent in a refuse frame on the channel, which RPA Control relays. RPA Control
 * itself sends channel_unknown: 404 when it knows at once, else a close with 4440 after the 101.
 */
export const RESUME_ERRORS = Object.freeze({
  channel_unknown: Object.freeze({ http: 404, close: 4440, frame: false, sender: 'service', worker: 'stop' }),
  resume_refused: Object.freeze({ http: null, close: null, frame: true, sender: 'machine', worker: 'stop' }),
  resume_lost: Object.freeze({ http: null, close: null, frame: true, sender: 'machine', worker: 'stop' }),
});
