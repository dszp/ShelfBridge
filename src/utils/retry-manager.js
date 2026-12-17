/**
 * Unified retry manager with exponential backoff for HTTP requests
 *
 * This class provides consistent retry logic across all API clients,
 * with configurable backoff strategies for different error types.
 */
import logger from '../logger.js';
import { sleep } from './time.js';

// Longest wait for a rate limit to clear. A server asking for more than this
// (an exhausted daily quota, for example) fails now instead of stalling the sync.
const MAX_RATE_LIMIT_WAIT_MS = 60000;
const RATE_LIMIT_JITTER_MS = 250;

/**
 * Retry strategies for different error types
 */
export const RetryStrategy = {
  // No retries
  NONE: 'none',
  // Standard exponential backoff: 1s, 2s, 4s
  STANDARD: 'standard',
  // Aggressive backoff for rate limits: 2s, 4s, 8s
  AGGRESSIVE: 'aggressive',
  // Conservative backoff: 500ms, 1s, 2s
  CONSERVATIVE: 'conservative',
};

const RETRYABLE_NETWORK_ERROR_CODES = new Set([
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EAI_AGAIN',
]);

/**
 * Configuration for retry behavior per error type
 */
const DEFAULT_RETRY_CONFIG = {
  // Network errors (timeouts, connection issues)
  network: {
    strategy: RetryStrategy.STANDARD,
    maxRetries: 2,
    shouldRetry: error => {
      return (
        !error.response &&
        (RETRYABLE_NETWORK_ERROR_CODES.has(error.code) ||
          (error.message && error.message.toLowerCase().includes('timeout')))
      );
    },
  },

  // Server errors (5xx)
  serverError: {
    strategy: RetryStrategy.STANDARD,
    maxRetries: 2,
    shouldRetry: error => {
      return (
        error.response &&
        error.response.status >= 500 &&
        error.response.status < 600
      );
    },
  },

  // Rate limiting (429)
  rateLimit: {
    strategy: RetryStrategy.AGGRESSIVE,
    maxRetries: 4,
    shouldRetry: error => {
      return error.response && error.response.status === 429;
    },
  },

  // Client errors (4xx excluding 429)
  clientError: {
    strategy: RetryStrategy.STANDARD,
    maxRetries: 2,
    shouldRetry: error => {
      return (
        error.response &&
        error.response.status >= 400 &&
        error.response.status < 500 &&
        error.response.status !== 429
      ); // 429 handled separately
    },
  },
};

/**
 * Calculates backoff delay based on strategy and attempt number
 */
function calculateBackoffDelay(strategy, attempt) {
  switch (strategy) {
    case RetryStrategy.CONSERVATIVE:
      return 500 * Math.pow(2, attempt); // 500ms, 1s, 2s
    case RetryStrategy.STANDARD:
      return 1000 * Math.pow(2, attempt); // 1s, 2s, 4s
    case RetryStrategy.AGGRESSIVE:
      return 2000 * Math.pow(2, attempt); // 2s, 4s, 8s
    case RetryStrategy.NONE:
    default:
      return 0;
  }
}

/**
 * Reads how long the server asked us to wait, from Retry-After (seconds or an
 * HTTP date) or x-ratelimit-reset (Unix seconds). Returns null if neither is usable.
 */
function getServerWaitMs(headers = {}) {
  const retryAfter = headers['retry-after'];
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const waitMs = Number.isFinite(seconds)
      ? seconds * 1000
      : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(waitMs)) return Math.max(0, waitMs);
  }

  const resetSeconds = Number(headers['x-ratelimit-reset']);
  if (resetSeconds > 0) return Math.max(0, resetSeconds * 1000 - Date.now());

  return null;
}

/**
 * Calculates the wait before retrying a 429. The server's own timing wins, but
 * repeat failures still back off: one request can cost more than the single
 * token that a short Retry-After waits for.
 */
function calculateRateLimitDelay(error, strategy, attempt) {
  const backoffMs = calculateBackoffDelay(strategy, attempt);
  const serverWaitMs = getServerWaitMs(error.response?.headers);

  if (serverWaitMs === null) {
    const cappedMs = Math.min(backoffMs, MAX_RATE_LIMIT_WAIT_MS);
    return Math.round(cappedMs / 2 + (Math.random() * cappedMs) / 2);
  }

  const floorMs = attempt > 0 ? backoffMs / 2 : 0;
  return Math.round(
    Math.max(serverWaitMs, floorMs) + Math.random() * RATE_LIMIT_JITTER_MS,
  );
}

/**
 * Determines error category and retry configuration
 */
function getRetryConfig(error, customConfig = {}) {
  const config = { ...DEFAULT_RETRY_CONFIG, ...customConfig };

  // Check each category in order of specificity
  for (const [category, categoryConfig] of Object.entries(config)) {
    if (categoryConfig.shouldRetry(error)) {
      return { category, ...categoryConfig };
    }
  }

  // No retry configuration found
  return { category: 'unknown', strategy: RetryStrategy.NONE, maxRetries: 0 };
}

/**
 * Gets human-readable error type for logging
 */
function getErrorType(error, category) {
  if (category === 'rateLimit') {
    return 'Rate limit (429)';
  } else if (category === 'serverError') {
    return `Server error (${error.response?.status})`;
  } else if (category === 'clientError') {
    return `Client error (${error.response?.status})`;
  } else if (category === 'network') {
    return `Network error (${error.code || 'timeout'})`;
  } else {
    return `Unknown error (${error.response?.status || error.code})`;
  }
}

/**
 * Unified retry manager class
 */
export class RetryManager {
  constructor(serviceName, customRetryConfig = {}) {
    this.serviceName = serviceName;
    this.retryConfig = { ...DEFAULT_RETRY_CONFIG, ...customRetryConfig };
    this.sleep = sleep;
  }

  /**
   * Execute a function with retry logic
   * @param {Function} fn - Async function to execute
   * @param {Object} options - Override options
   * @returns {Promise} - Result of the function
   */
  async executeWithRetry(fn, options = {}) {
    const { maxRetries: globalMaxRetries, onRetry } = options;
    let attempt = 0;

    while (true) {
      try {
        const result = await fn();

        // Log successful retry if this wasn't the first attempt
        if (attempt > 0) {
          logger.info(
            `${this.serviceName} request succeeded after ${attempt} retries`,
          );
        }

        return result;
      } catch (error) {
        const retryConfig = getRetryConfig(error, this.retryConfig);
        const maxRetries =
          globalMaxRetries !== undefined
            ? globalMaxRetries
            : retryConfig.maxRetries;

        // Check if we should retry this error type
        if (
          retryConfig.strategy === RetryStrategy.NONE ||
          attempt >= maxRetries
        ) {
          // Log final failure
          if (attempt > 0) {
            logger.error(
              `${this.serviceName} request failed after ${attempt} retries`,
            );
          }
          throw error;
        }

        // Calculate backoff delay
        const isRateLimit = retryConfig.category === 'rateLimit';
        const backoffMs = isRateLimit
          ? calculateRateLimitDelay(error, retryConfig.strategy, attempt)
          : calculateBackoffDelay(retryConfig.strategy, attempt);
        const errorType = getErrorType(error, retryConfig.category);

        if (
          isRateLimit &&
          backoffMs > MAX_RATE_LIMIT_WAIT_MS + RATE_LIMIT_JITTER_MS
        ) {
          logger.error(
            `${this.serviceName} rate limit needs a ${Math.ceil(backoffMs / 1000)}s wait, more than the ${MAX_RATE_LIMIT_WAIT_MS / 1000}s maximum. Not retrying.`,
          );
          throw error;
        }

        // Log retry attempt
        logger.warn(
          `${errorType} contacting ${this.serviceName} (attempt ${attempt + 1}/${maxRetries + 1}). Retrying in ${backoffMs} ms…`,
          {
            service: this.serviceName,
            errorType: retryConfig.category,
            attempt: attempt + 1,
            maxAttempts: maxRetries + 1,
            backoffMs,
            statusCode: error.response?.status,
            errorCode: error.code,
          },
        );

        // Call retry callback if provided
        if (onRetry) {
          await onRetry(error, attempt, backoffMs);
        }

        // Wait before retry
        if (backoffMs > 0) {
          await this.sleep(backoffMs);
        }

        attempt++;
      }
    }
  }

  /**
   * Update retry configuration for specific error categories
   * @param {Object} newConfig - New configuration to merge
   */
  updateConfig(newConfig) {
    this.retryConfig = { ...this.retryConfig, ...newConfig };
  }

  /**
   * Get current retry statistics (for monitoring/debugging)
   * @returns {Object} Current configuration and statistics
   */
  getConfig() {
    return {
      serviceName: this.serviceName,
      retryConfig: this.retryConfig,
      strategies: RetryStrategy,
    };
  }
}

/**
 * Factory function to create service-specific retry managers
 */
export function createRetryManager(serviceName, customConfig = {}) {
  return new RetryManager(serviceName, customConfig);
}

/**
 * Pre-configured retry managers for common services
 * Both services now use the same aggressive retry strategy for consistency
 */
export const HardcoverRetryManager = createRetryManager('Hardcover');

export const AudiobookshelfRetryManager = createRetryManager('Audiobookshelf');
