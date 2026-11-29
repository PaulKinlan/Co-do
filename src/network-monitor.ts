/**
 * Network Request Logger & CSP Violation Monitor
 *
 * Provides visibility into the application's Content Security Policy by:
 * - Listening for `securitypolicyviolation` events
 * - Tracking network requests via PerformanceObserver (Resource Timing API)
 * - Capturing buffered violations via ReportingObserver (Chrome 69+)
 * - Deriving the active CSP state from the provider cookie + registry
 *
 * See: https://github.com/PaulKinlan/Co-do/issues/154
 */

import { showToast } from './toasts';
import {
  getProviderCookie,
  PROVIDER_REGISTRY,
} from './provider-registry';
import {
  ENDPOINT_COOKIE_NAME,
  parseCookies,
  validateCustomEndpointOrigin,
} from '../server/providers';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Classification of a network request's outcome. */
export type RequestStatus =
  | 'success'
  | 'cached'
  | 'blocked'
  | 'error'
  | 'opaque';

/** A single logged network request (from PerformanceObserver). */
export interface NetworkRequest {
  kind: 'request';
  timestamp: number;
  url: string;
  initiatorType: string;
  status: RequestStatus;
  duration: number;
  transferSize: number;
  decodedBodySize: number;
  responseStatus: number;
}

/** A single CSP violation event. */
export interface CspViolation {
  kind: 'violation';
  timestamp: number;
  effectiveDirective: string;
  blockedUri: string;
  violatedDirective: string;
  originalPolicy: string;
  sourceFile: string;
  lineNumber: number;
  columnNumber: number;
  sample: string;
  documentUri: string;
  disposition: string;
}

/** Union type for all log entries. */
export type LogEntry = NetworkRequest | CspViolation;

/** Describes the current CSP state derived from the provider cookie. */
export interface CspState {
  status: 'locked' | 'restricted';
  provider: string | null;
  domains: string[];
  /** True when the cookie suggests a provider but violations indicate the CSP header hasn't been applied yet (needs page reload). */
  pendingReload: boolean;
}

/** Summary statistics. */
export interface MonitorStats {
  totalEntries: number;
  totalViolations: number;
  uniqueViolations: number;
  requestsByStatus: Record<RequestStatus, number>;
}

/** Callback signature for violation listeners. */
export type ViolationCallback = (violation: CspViolation) => void;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Maximum entries in the circular buffer. */
const MAX_BUFFER_SIZE = 500;

/** Maximum number of unique toasts shown for violations. */
const MAX_VIOLATION_TOASTS = 5;

/** Deduplication window for toast notifications (ms). */
const TOAST_DEDUP_WINDOW_MS = 5000;

// ---------------------------------------------------------------------------
// Network Monitor
// ---------------------------------------------------------------------------

export class NetworkMonitor {
  private buffer: LogEntry[] = [];
  private bufferWriteIndex = 0;
  private bufferFull = false;
  private violationCount = 0;
  private violationDedupMap = new Map<string, number>();
  private violationDedupSet = new Set<string>();
  private violationToastCount = 0;
  private violationCallbacks: ViolationCallback[] = [];
  private initialized = false;

  // Event handler references for cleanup
  private boundCspHandler: ((e: SecurityPolicyViolationEvent) => void) | null =
    null;
  private performanceObserver: PerformanceObserver | null = null;
  private reportingObserver: unknown = null;

  /**
   * Start all monitoring. Safe to call multiple times.
   */
  initialize(): void {
    if (this.initialized) return;
    this.initialized = true;

    this.startCspViolationListener();
    this.startPerformanceObserver();
    this.startReportingObserver();
  }

  /**
   * Stop all monitoring and clear state.
   */
  destroy(): void {
    if (this.boundCspHandler) {
      document.removeEventListener(
        'securitypolicyviolation',
        this.boundCspHandler,
      );
      this.boundCspHandler = null;
    }
    if (this.performanceObserver) {
      this.performanceObserver.disconnect();
      this.performanceObserver = null;
    }
    if (this.reportingObserver && typeof (this.reportingObserver as PerformanceObserver).disconnect === 'function') {
      (this.reportingObserver as PerformanceObserver).disconnect();
      this.reportingObserver = null;
    }
    this.initialized = false;
    this.buffer = [];
    this.bufferWriteIndex = 0;
    this.bufferFull = false;
    this.violationCount = 0;
    this.violationDedupMap.clear();
    this.violationDedupSet.clear();
    this.violationToastCount = 0;
    this.violationCallbacks = [];
  }

  // -----------------------------------------------------------------------
  // CSP Violation Listener
  // -----------------------------------------------------------------------

  private startCspViolationListener(): void {
    this.boundCspHandler = (event: SecurityPolicyViolationEvent) => {
      this.handleCspViolation(event);
    };
    document.addEventListener('securitypolicyviolation', this.boundCspHandler);
  }

  /**
   * Process a CSP violation event. Exposed for testing.
   */
  /**
   * True for CSP violations that are artifacts of the Vite dev server rather
   * than the app. Vite's dependency optimizer ships pre-bundled deps that use
   * `eval`, which trips the app's strict CSP. None of this happens in the
   * production build, so reporting it only adds noise to the console and the
   * in-app firewall. Scoped to dev only.
   */
  private isViteDevViolation(blockedUri: string, sourceFile: string): boolean {
    if (!import.meta.env.DEV) return false;
    // Only the `eval` noise from Vite's pre-bundled deps. Crucially, gate on
    // `blockedUri === 'eval'` so genuine violations that merely originate in a
    // Vite-served module (e.g. a real connect-src block) are still reported.
    if (blockedUri !== 'eval') return false;
    return (
      sourceFile.includes('/node_modules/.vite/') ||
      sourceFile.includes('/@vite/') ||
      sourceFile.includes('/@fs/')
    );
  }

  handleCspViolation(event: SecurityPolicyViolationEvent): void {
    if (this.isViteDevViolation(event.blockedURI, event.sourceFile ?? '')) {
      return;
    }

    const violation: CspViolation = {
      kind: 'violation',
      timestamp: Date.now(),
      effectiveDirective: event.effectiveDirective,
      blockedUri: event.blockedURI,
      violatedDirective: event.violatedDirective,
      originalPolicy: event.originalPolicy,
      sourceFile: event.sourceFile,
      lineNumber: event.lineNumber,
      columnNumber: event.columnNumber,
      sample: event.sample,
      documentUri: event.documentURI,
      disposition: event.disposition,
    };

    this.addEntry(violation);

    // Structured console warning
    console.warn('[CSP Violation]', {
      directive: violation.effectiveDirective,
      blockedUri: violation.blockedUri,
      source: violation.sourceFile
        ? `${violation.sourceFile}:${violation.lineNumber}:${violation.columnNumber}`
        : '(unknown)',
      disposition: violation.disposition,
    });

    // Notify subscribers
    for (const cb of this.violationCallbacks) {
      try {
        cb(violation);
      } catch {
        // Swallow callback errors to avoid breaking the monitor
      }
    }

    // Deduplicated toast notification (enforce mode only)
    if (violation.disposition === 'enforce') {
      this.showViolationToast(violation);
    }
  }

  private showViolationToast(violation: CspViolation): void {
    const dedupKey = `${violation.effectiveDirective}|${violation.blockedUri}`;
    const now = Date.now();
    const lastSeen = this.violationDedupMap.get(dedupKey);

    // Skip if same violation was toasted within the dedup window
    if (lastSeen !== undefined && now - lastSeen < TOAST_DEDUP_WINDOW_MS) {
      return;
    }
    this.violationDedupMap.set(dedupKey, now);

    if (this.violationToastCount < MAX_VIOLATION_TOASTS) {
      this.violationToastCount++;
      const blocked = violation.blockedUri || 'inline';
      showToast(
        `Blocked: ${blocked} (${violation.effectiveDirective})`,
        'error',
        8000,
      );
    } else if (this.violationToastCount === MAX_VIOLATION_TOASTS) {
      this.violationToastCount++;
      showToast(
        'Further CSP violation notifications suppressed — check Network & Security panel',
        'warning',
        8000,
      );
    }
  }

  // -----------------------------------------------------------------------
  // PerformanceObserver (Resource Timing)
  // -----------------------------------------------------------------------

  private startPerformanceObserver(): void {
    if (typeof PerformanceObserver === 'undefined') return;

    try {
      // Request a larger buffer to capture more entries before overflow
      if (typeof performance?.setResourceTimingBufferSize === 'function') {
        performance.setResourceTimingBufferSize(MAX_BUFFER_SIZE);
      }

      this.performanceObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          this.handleResourceEntry(entry as PerformanceResourceTiming);
        }
      });

      this.performanceObserver.observe({
        type: 'resource',
        buffered: true,
      });
    } catch {
      // PerformanceObserver may throw if the entry type is not supported
    }
  }

  /**
   * Process a PerformanceResourceTiming entry. Exposed for testing.
   */
  handleResourceEntry(entry: PerformanceResourceTiming): void {
    const request: NetworkRequest = {
      kind: 'request',
      timestamp: Math.round(performance.timeOrigin + entry.startTime),
      url: entry.name,
      initiatorType: entry.initiatorType,
      status: classifyRequest(entry),
      duration: Math.round(entry.duration),
      transferSize: entry.transferSize ?? 0,
      decodedBodySize: entry.decodedBodySize ?? 0,
      responseStatus: entry.responseStatus ?? 0,
    };

    this.addEntry(request);
  }

  // -----------------------------------------------------------------------
  // ReportingObserver (Chrome-only, buffered CSP reports)
  // -----------------------------------------------------------------------

  private startReportingObserver(): void {
    if (!('ReportingObserver' in globalThis)) return;

    try {
      // ReportingObserver has been available since Chrome 69
      const ReportingObserverCtor = (globalThis as Record<string, unknown>)
        .ReportingObserver as new (
        callback: (reports: ReportingObserverReport[]) => void,
        options: { types: string[]; buffered: boolean },
      ) => { observe(): void; disconnect(): void };

      const observer = new ReportingObserverCtor(
        (reports) => {
          for (const report of reports) {
            this.handleReport(report);
          }
        },
        { types: ['csp-violation'], buffered: true },
      );
      observer.observe();
      this.reportingObserver = observer;
    } catch {
      // Feature detection passed but construction failed
    }
  }

  /** Minimal shape of a reporting observer report body. */
  private handleReport(report: ReportingObserverReport): void {
    const body = report.body as Record<string, unknown> | null;
    if (!body) return;

    // ReportingObserver uses 'blockedURL' (capital URL) not 'blockedURI'
    const blockedUri = (body.blockedURL ?? body.blockedURI ?? '') as string;

    // Drop Vite dev-server artifacts (eval in pre-bundled deps) — dev only.
    if (this.isViteDevViolation(blockedUri, (body.sourceFile ?? '') as string)) {
      return;
    }

    const dedupKey = `${body.effectiveDirective}|${blockedUri}`;

    // Skip if we already captured this via SecurityPolicyViolationEvent (O(1) lookup)
    if (this.violationDedupSet.has(dedupKey)) return;

    const violation: CspViolation = {
      kind: 'violation',
      timestamp: Date.now(),
      effectiveDirective: (body.effectiveDirective ?? '') as string,
      blockedUri,
      violatedDirective: (body.violatedDirective ?? '') as string,
      originalPolicy: (body.originalPolicy ?? '') as string,
      sourceFile: (body.sourceFile ?? '') as string,
      lineNumber: (body.lineNumber ?? 0) as number,
      columnNumber: (body.columnNumber ?? 0) as number,
      sample: (body.sample ?? '') as string,
      documentUri: (body.documentURL ?? '') as string,
      disposition: (body.disposition ?? 'enforce') as string,
    };

    this.addEntry(violation);

    // Console warning for reporting-observer-sourced violations
    console.warn('[CSP Violation via ReportingObserver]', {
      directive: violation.effectiveDirective,
      blockedUri: violation.blockedUri,
    });
  }

  // -----------------------------------------------------------------------
  // Buffer management
  // -----------------------------------------------------------------------

  private addEntry(entry: LogEntry): void {
    if (entry.kind === 'violation') {
      this.violationCount++;
      this.violationDedupSet.add(
        `${entry.effectiveDirective}|${entry.blockedUri}`,
      );
    }

    if (this.bufferFull) {
      // Overwriting oldest entry — adjust violation count if needed
      const evicted = this.buffer[this.bufferWriteIndex]!;
      if (evicted.kind === 'violation') {
        this.violationCount--;
      }
      this.buffer[this.bufferWriteIndex] = entry;
    } else {
      this.buffer.push(entry);
      if (this.buffer.length >= MAX_BUFFER_SIZE) {
        this.bufferFull = true;
      }
    }
    this.bufferWriteIndex =
      (this.bufferWriteIndex + 1) % MAX_BUFFER_SIZE;
  }

  // -----------------------------------------------------------------------
  // CSP State
  // -----------------------------------------------------------------------

  /**
   * Derive the current CSP state from the provider cookie and registry.
   * This mirrors what the server does to build the CSP header.
   */
  getCspState(): CspState {
    const providerId = getProviderCookie();

    if (!providerId) {
      return { status: 'restricted', provider: null, domains: [], pendingReload: false };
    }

    const provider = PROVIDER_REGISTRY[providerId];
    if (!provider) {
      return { status: 'restricted', provider: null, domains: [], pendingReload: false };
    }

    const rawConnectSrc = [...provider.connectSrc];
    const cookieStr = typeof document !== 'undefined' ? document.cookie : '';
    const customOrigin = cookieStr
      ? validateCustomEndpointOrigin(parseCookies(cookieStr)[ENDPOINT_COOKIE_NAME])
      : null;
    if (customOrigin && !rawConnectSrc.includes(customOrigin)) {
      rawConnectSrc.push(customOrigin);
    }

    const domains = rawConnectSrc.map((src) =>
      src.replace(/^https?:\/\//, ''),
    );

    // Detect stale CSP: cookie says "locked" but violations show provider
    // domains are still blocked (CSP header hasn't been applied yet).
    const entries = this.getEntries();
    const pendingReload = entries.some((e) => {
      if (e.kind !== 'violation') return false;
      return rawConnectSrc.some((src) => {
        const host = src.replace(/^https?:\/\//, '').replace(/^\*\./, '').replace(/:\*$/, '');
        return e.blockedUri.includes(host);
      });
    });

    return {
      status: 'locked',
      provider: provider.name,
      domains,
      pendingReload,
    };
  }

  // -----------------------------------------------------------------------
  // Public API
  // -----------------------------------------------------------------------

  /** Subscribe to CSP violation events. Returns unsubscribe function. */
  onViolation(callback: ViolationCallback): () => void {
    this.violationCallbacks.push(callback);
    return () => {
      const idx = this.violationCallbacks.indexOf(callback);
      if (idx !== -1) this.violationCallbacks.splice(idx, 1);
    };
  }

  /** Get all entries (newest last). */
  getEntries(): LogEntry[] {
    if (!this.bufferFull) return this.buffer.slice();
    // Ring buffer: entries from write index to end, then start to write index
    return [
      ...this.buffer.slice(this.bufferWriteIndex),
      ...this.buffer.slice(0, this.bufferWriteIndex),
    ];
  }

  /** Get only CSP violations. */
  getViolations(): CspViolation[] {
    return this.buffer.filter((e): e is CspViolation => e.kind === 'violation');
  }

  /** Get only network requests. */
  getRequests(): NetworkRequest[] {
    return this.buffer.filter(
      (e): e is NetworkRequest => e.kind === 'request',
    );
  }

  /** Get summary statistics. */
  getStats(): MonitorStats {
    const violations = this.getViolations();
    const requests = this.getRequests();
    const uniqueViolationKeys = new Set(
      violations.map((v) => `${v.effectiveDirective}|${v.blockedUri}`),
    );

    const requestsByStatus: Record<RequestStatus, number> = {
      success: 0,
      cached: 0,
      blocked: 0,
      error: 0,
      opaque: 0,
    };
    for (const r of requests) {
      requestsByStatus[r.status]++;
    }

    return {
      totalEntries: this.buffer.length,
      totalViolations: violations.length,
      uniqueViolations: uniqueViolationKeys.size,
      requestsByStatus,
    };
  }

  /** Get the total number of CSP violations (for badge display). */
  getViolationCount(): number {
    return this.violationCount;
  }

  /** Clear all logged data and reset dedup state. */
  clear(): void {
    this.buffer = [];
    this.bufferWriteIndex = 0;
    this.bufferFull = false;
    this.violationCount = 0;
    this.violationDedupMap.clear();
    this.violationDedupSet.clear();
    this.violationToastCount = 0;
  }
}

// ---------------------------------------------------------------------------
// Request classification
// ---------------------------------------------------------------------------

/** Classify a PerformanceResourceTiming entry by its outcome. */
export function classifyRequest(
  entry: PerformanceResourceTiming,
): RequestStatus {
  const transferSize = entry.transferSize ?? 0;
  const decodedBodySize = entry.decodedBodySize ?? 0;
  const duration = entry.duration ?? 0;
  const responseStatus = entry.responseStatus ?? 0;

  // Blocked by CSP: no transfer, no body, instant
  if (transferSize === 0 && decodedBodySize === 0 && duration === 0) {
    return 'blocked';
  }

  // Served from cache: no transfer but has decoded body
  if (transferSize === 0 && decodedBodySize > 0) {
    return 'cached';
  }

  // HTTP error
  if (responseStatus >= 400) {
    return 'error';
  }

  // Opaque response (CORS, etc.): status 0 but took time
  if (responseStatus === 0 && duration > 0) {
    return 'opaque';
  }

  return 'success';
}

// ---------------------------------------------------------------------------
// ReportingObserver type shim (not in standard lib)
// ---------------------------------------------------------------------------

interface ReportingObserverReport {
  type: string;
  url: string;
  body: unknown;
}

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

export const networkMonitor = new NetworkMonitor();
