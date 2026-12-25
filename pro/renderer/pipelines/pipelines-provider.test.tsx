import { render, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { stubApi } from '@renderer/test-support';
import { PipelinesProvider } from './pipelines-provider';

const ROOT = '/Users/emmaw/code/production-pipeline';

describe('the pipelines feed', () => {
  it('subscribes while shown and releases it once hidden - main counts per window', async () => {
    const api = stubApi({
      pipelines: {
        subscribe: vi.fn(async () => ({ ok: true })),
        unsubscribe: vi.fn(async () => ({ ok: true })),
        list: vi.fn(async () => ({ snapshot: null })),
        refresh: vi.fn(async () => ({ ok: true })),
        onChanged: vi.fn(() => () => {}),
      },
    });
    const view = render(
      <PipelinesProvider cwd={ROOT} active>
        <div />
      </PipelinesProvider>,
    );
    await waitFor(() => expect(api.pipelines.subscribe).toHaveBeenCalledTimes(1));
    expect(api.pipelines.unsubscribe).not.toHaveBeenCalled();
    view.unmount();
    await waitFor(() => expect(api.pipelines.unsubscribe).toHaveBeenCalledTimes(1));
    expect(api.pipelines.unsubscribe).toHaveBeenCalledWith(ROOT);
  });
});
