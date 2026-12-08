// Razorpay Checkout.js loader + helpers (frontend only).
// Never expose secrets here — only the public Key ID (VITE_RAZORPAY_KEY_ID).
import { storeConfig } from "@shared/store.config";

const CHECKOUT_SRC = "https://checkout.razorpay.com/v1/checkout.js";

let loadPromise = null;

export function loadRazorpayCheckout() {
  if (typeof window !== "undefined" && window.Razorpay) {
    return Promise.resolve(true);
  }
  if (!loadPromise) {
    loadPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = CHECKOUT_SRC;
      script.async = true;
      script.onload = () => resolve(true);
      script.onerror = () =>
        reject(new Error("Failed to load Razorpay Checkout.js"));
      document.body.appendChild(script);
    });
  }
  return loadPromise;
}

export function openRazorpayCheckout({
  keyId,
  razorpayOrderId,
  amountInr,
  orderId,
  prefill = {},
  onSuccess,
  onDismiss,
  onPaymentFailed,
}) {
  if (!window.Razorpay) {
    throw new Error("Razorpay Checkout.js not loaded");
  }
  // A successful payment also closes the modal; never report a cancel
  // after the handler has already fired.
  let completed = false;
  const rzp = new window.Razorpay({
    key: keyId,
    order_id: razorpayOrderId,
    amount: Math.round(Number(amountInr) * 100),
    currency: storeConfig.site.currency,
    name: storeConfig.brand.shortName,
    description: `Order ${orderId}`,
    image: storeConfig.assets.ogImage,
    prefill,
    theme: { color: storeConfig.assets.themeColor },
    handler: (resp) => {
      completed = true;
      onSuccess?.(resp);
    },
    modal: {
      ondismiss: () => {
        if (!completed) onDismiss?.();
      },
    },
  });
  rzp.on("payment.failed", (resp) => {
    /* Razorpay keeps the modal open after a failed attempt so the
     * customer can retry the SAME gateway order. Marking the attempt as
     * failed here used to strand the eventual successful capture in
     * CONFLICT; treat this as an in-modal error only. */
    if (onPaymentFailed) onPaymentFailed(resp?.error);
    else onDismiss?.(resp?.error);
  });
  rzp.open();
  return rzp;
}
