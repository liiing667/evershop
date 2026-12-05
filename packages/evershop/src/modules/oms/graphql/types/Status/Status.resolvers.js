import { getConfig } from '../../../../../lib/util/getConfig.js';

export default {
  Query: {
    statusList: () => {
      const statusList = getConfig('oms.order.status', {});
      return Object.keys(statusList).map((key) => ({
        ...statusList[key],
        code: key
      }));
    },
    shipmentStatusList: () => {
      const statusList = getConfig('oms.order.shipmentStatus', {});
      return Object.keys(statusList).map((key) => ({
        ...statusList[key],
        code: key
      }));
    },
    paymentStatusList: () => {
      const statusList = getConfig('oms.order.paymentStatus', {});
      return Object.keys(statusList).map((key) => ({
        ...statusList[key],
        code: key
      }));
    },
    /**
     * The seven order-level rollup outputs (pending, partially_shipped,
     * shipped, partially_delivered, delivered, partially_canceled,
     * canceled). The order-grid Shipment Status filter must offer these —
     * `shipmentStatusList` only carries the three registered per-shipment
     * statuses and had no entries for the partial states, so filtering a grid
     * full of partially-shipped orders was impossible. Display names/badges
     * come from the same ROLLUP_DISPLAY map the Order.shipmentStatus
     * resolver uses, so the dropdown matches the rows.
     */
    shipmentRollupList: async () => {
      const { getRollupDisplay } = await import(
        '../../../services/rollupDisplay.js'
      );
      const display = getRollupDisplay();
      return Object.entries(display).map(([code, entry]) => ({
        code,
        name: entry.name,
        badge: entry.badge
      }));
    }
  }
};
