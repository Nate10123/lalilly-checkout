import { printfulAutoRequested, verifyPrintfulVariants } from '../_shared/printful.js';

// Cloudflare Pages Function — runs on Cloudflare's edge, never in the browser.
// Your Stripe secret key stays here and is never exposed to customers.
//
// Cloudflare's runtime is NOT Node.js — it's the same engine that powers
// Workers. That means: no process.env (use context.env instead), and
// requests/responses use the standard Web Fetch API, not Node's http module.

import Stripe from 'stripe';
import { PRODUCTS, getPriceCents, getProvider, getVariantId, getPrintifyProductId, hasSizes, hasColors } from '../_shared/products.js';
import { verifyPrintifyVariants } from '../_shared/printify.js';
import { EXTRA_PRODUCTS } from '../_shared/extra-products.js';
import { prepareWooCheckout } from '../_shared/woocommerce.js';

Object.assign(PRODUCTS, EXTRA_PRODUCTS);

// Matches the "Free shipping over $90" banner on the storefront.
const FREE_SHIPPING_THRESHOLD_CENTS = 9000;
const STANDARD_SHIPPING_CENTS = 499;

// Only explicitly authored cart-validation messages may reach a customer.
class CartValidationError extends Error {}

export async function onRequestPost(context) {
  const { request, env } = context;

  // Stripe's SDK defaults to a Node-only HTTP client. On Cloudflare's edge
  // runtime we have to explicitly tell it to use fetch() instead.
  try {
    const stripe = new Stripe(env.STRIPE_SECRET_KEY, {
      httpClient: Stripe.createFetchHttpClient(),
    });
    const { cart } = await request.json();

    if (!Array.isArray(cart) || cart.length === 0) {
      return new Response(JSON.stringify({ error: 'Cart is empty' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Normalize + validate quantities, colors, and sizes, using OUR price
    // list and OUR product definitions, never the browser's.
    const normalizedCart = cart.map((item) => {
      const product = PRODUCTS[item.id];
      if (!product) throw new CartValidationError('An item in your cart is no longer available.');
      const qty = Math.max(1, Math.min(50, parseInt(item.qty, 10) || 1));

      // Belt-and-suspenders: block any product that has no fulfillable
      // provider variant at all. Flat-priced products can use either a
      // Printful variant or a Printify variant, so both are valid fallbacks.
      if (
        !hasColors(product) &&
        !hasSizes(product) &&
        !product.printfulVariantId &&
        !product.printifyVariantId
      ) {
        throw new CartValidationError(`"${product.name}" isn't available for purchase yet.`);
      }

      const needsColor = hasColors(product);
      const needsSize = hasSizes(product);

      if (needsColor && (!item.color || !product.colors.includes(item.color))) {
        throw new CartValidationError(`Please choose a color for "${product.name}".`);
      }

      if (needsSize) {
        const validSizes = needsColor
          ? Object.keys(product.variantsByColor[item.color] || {})
          : Object.keys(product.sizes || {});
        if (!item.size || !validSizes.includes(item.size)) {
          throw new CartValidationError(`Please choose a size for "${product.name}".`);
        }
      }

      return {
        id: item.id,
        qty,
        ...(needsSize ? { size: item.size } : {}),
        ...(needsColor ? { color: item.color } : {}),
      };
    });

    const wooSnapshot = await prepareWooCheckout(env, normalizedCart, PRODUCTS, getPriceCents);
    const line_items = normalizedCart.map(({ id, qty, size, color }, index) => {
      const product = PRODUCTS[id];
      const priceCents = getPriceCents(product, size, color);
      if (priceCents == null) {
        throw new Error(`Missing price for "${product.name}"${size ? ` (${size})` : ''}.`);
      }
      const variantLabel = [color, size].filter(Boolean).join(' / ');
      return {
        price_data: {
          currency: 'usd',
          product_data: {
            name: variantLabel ? `${product.name} (${variantLabel})` : product.name,
            ...(wooSnapshot ? { metadata: { lalilly_line: String(index) } } : {}),
          },
          unit_amount: priceCents,
          ...(wooSnapshot ? { tax_behavior: 'exclusive' } : {}),
        },
        quantity: qty,
      };
    });

    // Figure out shipping the same way the storefront advertises it.
    const subtotalCents = normalizedCart.reduce((sum, { id, qty, size, color }) => {
      return sum + getPriceCents(PRODUCTS[id], size, color) * qty;
    }, 0);
    const qualifiesForFreeShipping =
      subtotalCents >= FREE_SHIPPING_THRESHOLD_CENTS ||
      // Some products (e.g. the Lilly Pug is calling Chain) ship free
      // regardless of order size — set `freeShipping: true` on a product
      // in products.js to waive shipping for the whole order whenever
      // that product is in the cart.
      normalizedCart.some(({ id }) => PRODUCTS[id].freeShipping);

    const shipping_options = [
      {
        shipping_rate_data: {
          type: 'fixed_amount',
          fixed_amount: {
            amount: qualifiesForFreeShipping ? 0 : STANDARD_SHIPPING_CENTS,
            currency: 'usd',
          },
          display_name: qualifiesForFreeShipping ? 'Free shipping' : 'Standard shipping',
          // The Tapstitch shirt ships internationally. Keep its ETA unset until
          // an actual supplier estimate is verified for the destination.
          ...(!wooSnapshot ? { delivery_estimate: {
            minimum: { unit: 'business_day', value: 5 },
            maximum: { unit: 'business_day', value: 10 },
          } } : {}),
        },
      },
    ];

    // Derive the site's own URL from the incoming request instead of an
    // env var — works automatically on any domain you point at this.
    const siteUrl = new URL(request.url).origin;

    const sessionConfig = {
      mode: 'payment',
      payment_method_types: ['card'],
      line_items,
      shipping_address_collection: { allowed_countries: ['US', 'CA'] },
      ...(wooSnapshot ? { phone_number_collection: { enabled: true } } : {}),
      shipping_options,
      allow_promotion_codes: true,
      success_url: `${siteUrl}/success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${siteUrl}/`,
      metadata: {
        ...(wooSnapshot ? { fulfillment: 'woocommerce', woo_snapshot: wooSnapshot.token } : { cart: JSON.stringify(normalizedCart) }),
        ...(!wooSnapshot && printfulAutoRequested(env) ? { printful_auto_fulfill: 'v1' } : {}),
      },
    };

    // Real sales tax collection. Requires activating Stripe Tax first
    // (Stripe Dashboard → Settings → Tax → Activate).
    if (env.ENABLE_STRIPE_TAX === 'true') {
      sessionConfig.automatic_tax = { enabled: true };
    }

    if (!wooSnapshot && printfulAutoRequested(env)) {
      await verifyPrintfulVariants(env, normalizedCart.filter(item => getProvider(PRODUCTS[item.id]) === 'printful')
        .map(item => getVariantId(PRODUCTS[item.id], item.size, item.color)));
    }
    if (!wooSnapshot) {
      await verifyPrintifyVariants(env, normalizedCart.filter(item => getProvider(PRODUCTS[item.id]) === 'printify').map(item => ({
        productId: getPrintifyProductId(PRODUCTS[item.id]), variantId: getVariantId(PRODUCTS[item.id], item.size, item.color),
        label: `${PRODUCTS[item.id].name}${item.size ? ` (${item.size})` : ''}`,
      })));
    }
    const session = await stripe.checkout.sessions.create(sessionConfig);
    if (wooSnapshot) {
      // Freeze mapping and prices for this payment, independent of subsequent catalog edits.
      await env.ORDERS.put(`woo-checkout:${wooSnapshot.token}`, JSON.stringify({ ...wooSnapshot, stripeSessionId: session.id }));
    }

    return new Response(JSON.stringify({ url: session.url }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (err) {
    const validation = err instanceof CartValidationError;
    const conflict = err?.statusCode === 409;
    if (!validation) console.error('Checkout session creation failed.');
    const message = validation ? err.message : conflict
      ? 'An item in your cart is no longer available in the selected option. Please check your cart.'
      : 'Could not start checkout. Please try again or contact support.';
    return new Response(JSON.stringify({ error: message }), {
      status: validation ? 400 : conflict ? 409 : 500,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }
}
