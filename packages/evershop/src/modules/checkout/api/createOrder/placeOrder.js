import { select } from '@evershop/postgres-query-builder';
import { translate } from '../../../../lib/locale/translate/translate.js';
import { error } from '../../../../lib/log/logger.js';
import { pool } from '../../../../lib/postgres/connection.js';
import { buildUrl } from '../../../../lib/router/buildUrl.js';
import {
  INTERNAL_SERVER_ERROR,
  INVALID_PAYLOAD,
  OK
} from '../../../../lib/util/httpStatus.js';
import { getCartByUUID } from '../../services/getCartByUUID.js';
import { createOrder } from '../../services/orderCreator.js';
import { resumeOrderFromCart } from '../../services/resumeCheckout.js';

/**
 * The order detail payload both response paths return: the row plus its items
 * and addresses, exactly as a freshly placed order is serialized. Kept in one
 * place so the recovery response cannot drift from the normal create path.
 */
async function loadOrderDetail(orderId) {
  const order = await select()
    .from('order')
    .where('uuid', '=', orderId)
    .load(pool);

  order.items = await select()
    .from('order_item')
    .where('order_item_order_id', '=', order.order_id)
    .execute(pool);

  order.shipping_address = await select()
    .from('order_address')
    .where('order_address_id', '=', order.shipping_address_id)
    .load(pool);

  order.billing_address = await select()
    .from('order_address')
    .where('order_address_id', '=', order.billing_address_id)
    .load(pool);

  return order;
}

export default async (request, response, next) => {
  try {
    const { cart_id } = request.body;

    // Recovery first. The order row is committed before its post-creation
    // payment step, and the cart is disabled in the same transaction as the
    // order. When a previous attempt with the SAME cart_id died during that
    // payment step (a free order stuck at "pending payment"), the cart is no
    // longer loadable but the order exists: finish it and return it instead
    // of failing — or creating a second order on a rebuilt cart. The check
    // is one indexed lookup and returns "nothing to resume" for every normal
    // first-time checkout, which keeps its direct create-and-complete path.
    const recovery = await resumeOrderFromCart(cart_id);
    if (recovery.resumed) {
      const order = await loadOrderDetail(recovery.order.uuid);
      response.status(OK);
      response.$body = {
        data: {
          ...order,
          links: [
            {
              rel: 'edit',
              href: buildUrl('orderEdit', { id: order.uuid }),
              action: 'GET',
              types: ['text/xml']
            }
          ]
        }
      };
      next();
      return;
    }

    // Verify cart
    const cart = await getCartByUUID(cart_id);
    if (!cart) {
      response.status(INVALID_PAYLOAD);
      response.json({
        error: {
          message: translate('Invalid cart'),
          status: INVALID_PAYLOAD
        }
      });
      return;
    } else if (cart.hasError()) {
      const errors = cart.getErrors();
      response.status(INVALID_PAYLOAD);
      response.json({
        error: {
          message: Object.values(errors)[0],
          status: INVALID_PAYLOAD
        }
      });
      return;
    }

    const { uuid: orderId } = await createOrder(cart);

    // Load created order
    const order = await loadOrderDetail(orderId);

    response.status(OK);
    response.$body = {
      data: {
        ...order,
        links: [
          {
            rel: 'edit',
            href: buildUrl('orderEdit', { id: order.uuid }),
            action: 'GET',
            types: ['text/xml']
          }
        ]
      }
    };
    next();
  } catch (e) {
    error(e);
    response.status(INTERNAL_SERVER_ERROR);
    response.json({
      error: {
        message: e.message,
        status: INTERNAL_SERVER_ERROR
      }
    });
  }
};
