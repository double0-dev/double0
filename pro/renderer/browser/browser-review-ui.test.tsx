import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BrowserElement } from '../../main/browser/element';
import { ElementComposer } from './browser-review-ui';

const el = (over: Partial<BrowserElement> = {}): BrowserElement => ({
  url: 'http://localhost:5173/checkout',
  title: 'Checkout',
  viewport: { width: 393, height: 852, dpr: 3, scale: 1, offsetX: 0, offsetY: 0 },
  selector: 'header [data-testid="pay"]',
  path: [],
  tag: 'button',
  name: 'Pay now',
  attributes: { class: 'btn primary', 'data-testid': 'pay' },
  rect: { x: 0, y: 0, width: 199, height: 40 },
  styles: {
    padding: '8px 12px',
    'font-size': '13px',
    'line-height': '20px',
    'font-weight': '600',
    'font-family': 'Inter',
    'background-color': 'rgb(37, 99, 235)',
  },
  components: ['CheckoutButton', 'Header', 'App', 'Root'],
  source: { file: '/Users/emmaw/acme/src/components/checkout-button.tsx', line: 42, column: 7 },
  ...over,
});

const props = {
  style: {},
  sending: false,
  error: null,
  onAdd: () => {},
  onSend: () => {},
  onSendAll: () => {},
  onClose: () => {},
  text: '',
  onText: () => {},
};

describe('ElementComposer source link', () => {
  it('opens the source when it lies in the session folder', async () => {
    const onOpenSource = vi.fn();
    render(<ElementComposer {...props} element={el()} onOpenSource={onOpenSource} />);
    await userEvent.click(screen.getByRole('button', { name: 'checkout-button.tsx:42' }));
    expect(onOpenSource).toHaveBeenCalledTimes(1);
  });

  it('shows the location without a link otherwise, and the component with no source', () => {
    const { unmount } = render(<ElementComposer {...props} element={el()} />);
    expect(screen.getByText('checkout-button.tsx:42').tagName).toBe('SPAN');
    unmount();
    render(<ElementComposer {...props} element={el({ source: undefined })} />);
    expect(screen.getByText('CheckoutButton')).toBeTruthy();
  });
});

describe('ElementComposer comment', () => {
  // The page holds the text: a reload under the box, or the tab hidden and
  // shown again, remounts the box - its own state lost the comment.
  it('shows the comment the page holds, after a remount too', () => {
    const { unmount } = render(<ElementComposer {...props} element={el()} text="Make it wider" />);
    unmount();
    render(<ElementComposer {...props} element={el()} text="Make it wider" />);
    expect(screen.getByRole('textbox', { name: 'Comment' })).toHaveValue('Make it wider');
  });

  it('hands every edit to the page', async () => {
    const onText = vi.fn();
    render(<ElementComposer {...props} element={el()} onText={onText} />);
    await userEvent.type(screen.getByRole('textbox', { name: 'Comment' }), 'x');
    expect(onText).toHaveBeenCalledWith('x');
  });
});
