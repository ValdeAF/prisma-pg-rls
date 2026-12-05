import { describe, expect, it } from 'vitest';
import {
  getContext,
  isValidTenantId,
  requireTenantId,
  runAsSystem,
  runAsTenant,
  runWithContext,
  type TenantContext,
} from '../../src/context';

describe('context', () => {
  it('returns undefined outside any context and throws on requireTenantId()', () => {
    expect(getContext()).toBeUndefined();
    expect(() => requireTenantId()).toThrow('No tenant in request context');
  });

  it('throws on requireTenantId() inside runAsSystem()', () => {
    runAsSystem(() => {
      expect(getContext()).toEqual({ system: true });
      expect(() => requireTenantId()).toThrow('No tenant in request context');
    });
    expect(getContext()).toBeUndefined();
  });

  it('supports positive numeric, string UUID, and numeric 0 tenant IDs', () => {
    const numResult = runAsTenant(123, () => {
      expect(getContext()).toEqual({ tenantId: 123 });
      return requireTenantId();
    });
    expect(numResult).toBe(123);

    const strResult = runAsTenant('org-uuid-1', () => {
      expect(getContext()).toEqual({ tenantId: 'org-uuid-1' });
      return requireTenantId();
    });
    expect(strResult).toBe('org-uuid-1');

    const zeroResult = runAsTenant(0, () => {
      expect(getContext()).toEqual({ tenantId: 0 });
      return requireTenantId();
    });
    expect(zeroResult).toBe(0);
    expect(isValidTenantId(0)).toBe(true);
  });

  it('rejects invalid tenant IDs in runAsTenant()', () => {
    const invalidInputs: unknown[] = ['', '   ', NaN, Infinity, -Infinity, null, undefined];
    for (const bad of invalidInputs) {
      expect(() => runAsTenant(bad as string | number, () => 'never')).toThrow(
        'Invalid tenantId provided to runAsTenant',
      );
      expect(isValidTenantId(bad)).toBe(false);
    }
  });

  it('properly shadows and restores outer context in nested runAsTenant and runAsSystem calls', () => {
    runAsTenant('tenant-a', () => {
      expect(requireTenantId()).toBe('tenant-a');

      runAsTenant('tenant-b', () => {
        expect(requireTenantId()).toBe('tenant-b');
      });
      expect(requireTenantId()).toBe('tenant-a');

      runAsSystem(() => {
        expect(getContext()).toEqual({ system: true });
        expect(() => requireTenantId()).toThrow('No tenant in request context');
      });
      expect(requireTenantId()).toBe('tenant-a');
    });

    expect(getContext()).toBeUndefined();
  });

  it('shallow-copies the context passed to runWithContext() so external mutations do not affect it', () => {
    const ctx: TenantContext<number> = { tenantId: 42 };
    runWithContext(ctx, () => {
      ctx.tenantId = 999;
      ctx.system = true;
      expect(getContext()).toEqual({ tenantId: 42 });
      expect(requireTenantId()).toBe(42);
    });
    expect(getContext()).toBeUndefined();
  });

  it('executes lazy thenables synchronously inside runAsTenant via Promise.resolve()', async () => {
    const lazyQuery: PromiseLike<string | number | undefined> = {
      then<TResult1 = string | number | undefined, TResult2 = never>(
        onfulfilled?:
          | ((value: string | number | undefined) => TResult1 | PromiseLike<TResult1>)
          | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
      ): PromiseLike<TResult1 | TResult2> {
        const observed = getContext()?.tenantId;
        return Promise.resolve(observed).then(onfulfilled, onrejected);
      },
    };

    const returnedPromise = runAsTenant('lazy-tenant', () => lazyQuery);
    // Outside runAsTenant now, yet the thenable already ran inside storage.run
    expect(getContext()).toBeUndefined();
    expect(await returnedPromise).toBe('lazy-tenant');
  });

  it('maintains AsyncLocalStorage isolation across concurrent interleaved async operations', async () => {
    const delay = (ms: number): Promise<void> =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      });

    const tenants = ['t-1', 0, 't-3', 404, 't-5'] as const;
    const results = await Promise.all(
      tenants.map((tid, idx) =>
        runAsTenant(tid, async () => {
          const before = requireTenantId();
          await delay((tenants.length - idx) * 5);
          const middle = getContext()?.tenantId;
          await delay(idx * 3);
          const after = requireTenantId();
          return { expected: tid, before, middle, after };
        }),
      ),
    );

    for (const r of results) {
      expect(r.before).toBe(r.expected);
      expect(r.middle).toBe(r.expected);
      expect(r.after).toBe(r.expected);
    }
    expect(getContext()).toBeUndefined();
  });
});
