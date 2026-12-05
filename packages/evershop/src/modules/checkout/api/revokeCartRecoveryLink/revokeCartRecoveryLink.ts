import { error } from '../../../../lib/log/logger.js';
import {
  INTERNAL_SERVER_ERROR,
  INVALID_PAYLOAD,
  OK
} from '../../../../lib/util/httpStatus.js';
import type { EvershopRequest } from '../../../../types/request.js';
import type { EvershopResponse } from '../../../../types/response.js';
import { revokeCartRecoveryLink } from '../../services/cartRecoveryLink.js';

interface RevokeCartRecoveryLinkBody {
  token?: string;
  cartId?: number;
  linkId?: number | string;
  reason?: string;
  revokedBy?: string;
}

/**
 * Admin/operator revocation for a cart-recovery link. Select one link by the
 * raw token, or every active link for a cart by `cartId`; `linkId` accepts
 * the numeric id or UUID. Confirmed links are retained as terminal history.
 */
export default async function revokeCartRecoveryLinkRoute(
  request: EvershopRequest,
  response: EvershopResponse,
  // Three arguments make this an active handler; see the framework's route
  // handler arity convention.
  _next: () => void
): Promise<void> {
  const body = (request.body ?? {}) as RevokeCartRecoveryLinkBody;
  const hasSelector =
    Boolean(body.token) ||
    body.cartId !== undefined ||
    body.linkId !== undefined;
  if (!hasSelector) {
    response.status(INVALID_PAYLOAD).json({
      error: {
        status: INVALID_PAYLOAD,
        message: 'One of token, cartId or linkId is required'
      }
    });
    return;
  }

  try {
    const { links } = await revokeCartRecoveryLink({
      token: body.token,
      cartId: body.cartId === undefined ? undefined : Number(body.cartId),
      linkId: body.linkId,
      reason: body.reason,
      revokedBy: body.revokedBy ?? request.getCurrentUser?.()?.email ?? 'admin'
    });
    response.status(OK).json({
      data: {
        revoked: links.filter((link) => link.status === 'revoked').length,
        links
      }
    });
  } catch (e) {
    error(e);
    const status =
      e instanceof TypeError ? INVALID_PAYLOAD : INTERNAL_SERVER_ERROR;
    response.status(status).json({
      error: {
        status,
        message: (e as Error).message
      }
    });
  }
}
