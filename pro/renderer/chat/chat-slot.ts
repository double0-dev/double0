import { MessagesSquare } from 'lucide-react';
import type { SessionViewSlot } from '@renderer/lib/extension/types';
import { raiseAwayAlerts } from './away';
import { chatShowsInput, hasChatJump, jumpChatToInput } from './chat-jump';
import { ChatLayer } from './chat-layer';
import { forgetChatSession } from './chat-store';
import { useChatRuntimeChoice } from './new-session-runtime';
import { ACP_RUNTIME } from '../../main/agent-chat/agents';

/**
 * Chat: the chat view's
 * layer and state, the Inputs list's jumps through it, the dialog's pickers.
 */
export const chatSlot: SessionViewSlot = {
  view: 'chat',
  runtime: ACP_RUNTIME,
  labels: {
    show: 'Show as chat',
    button: 'Chat',
    buttonTitle: (cliName) => `Show this ${cliName} as a chat`,
  },
  Icon: MessagesSquare,
  bridge: () => window.api?.chat,
  Layer: ChatLayer,
  forget: forgetChatSession,
  raiseAwayAlerts,
  hasJump: hasChatJump,
  showsInput: chatShowsInput,
  jumpToInput: jumpChatToInput,
  useRuntimeChoice: useChatRuntimeChoice,
};
