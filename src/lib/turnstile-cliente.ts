/**
 * Cloudflare Turnstile en los formularios chicos de la tienda (newsletter, "Avisame cuando vuelva"): el
 * script se carga RECIÉN cuando la clienta empieza a usar el formulario (primer foco), y solo si el servidor
 * pasó una site key (data-sitekey). Cada formulario usa su acción (el servidor exige esa misma). El checkout
 * tiene su propio hook (src/components/checkout/Checkout.tsx). Solo navegador.
 */

const URL_SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

interface ApiTurnstileMinima {
  render(
    elemento: HTMLElement,
    opciones: {
      sitekey: string;
      action: string;
      language: string;
      callback: (token: string) => void;
      'expired-callback': () => void;
      'error-callback': () => void;
    },
  ): string;
  reset(widgetId: string): void;
}

const api = () => (window as unknown as { turnstile?: ApiTurnstileMinima }).turnstile;

let script: Promise<void> | null = null;

function cargarScript(): Promise<void> {
  script ??= new Promise<void>((resolver, rechazar) => {
    // Si otro componente ya lo pidió (el checkout tiene su propio cargador), se espera ese: dos api.js rompen.
    const existente = document.querySelector<HTMLScriptElement>('script[src^="https://challenges.cloudflare.com/turnstile/"]');
    if (existente) {
      existente.addEventListener('load', () => resolver(), { once: true });
      existente.addEventListener('error', () => rechazar(new Error('No se pudo cargar Turnstile')), { once: true });
      return;
    }
    const s = document.createElement('script');
    s.src = URL_SCRIPT;
    s.async = true;
    s.defer = true;
    s.onload = () => resolver();
    s.onerror = () => {
      script = null;
      rechazar(new Error('No se pudo cargar Turnstile'));
    };
    document.head.append(s);
  });
  return script;
}

export interface WidgetTurnstile {
  /** true si el formulario necesita token (hay site key). */
  activo: boolean;
  /** El token vigente, o null (todavía verificando, vencido o con error). */
  token(): string | null;
  /** Después de cada envío (los tokens son de un solo uso). */
  reiniciar(): void;
}

/**
 * Prepara el widget del formulario: lo dibuja en `contenedor` al primer foco dentro de `formulario`.
 * Sin site key devuelve un widget inactivo (no se pide token).
 */
export function prepararTurnstile(formulario: HTMLElement, contenedor: HTMLElement | null, siteKey: string | undefined, accion: string): WidgetTurnstile {
  if (!siteKey || !contenedor) return { activo: false, token: () => null, reiniciar: () => undefined };
  let token: string | null = null;
  let widget: string | null = null;
  const dibujar = () => {
    const t = api();
    if (!t || widget !== null) return;
    widget = t.render(contenedor, {
      sitekey: siteKey,
      action: accion,
      language: 'es',
      callback: (nuevo) => (token = nuevo),
      'expired-callback': () => (token = null),
      'error-callback': () => (token = null),
    });
  };
  formulario.addEventListener(
    'focusin',
    () => {
      if (api()) dibujar();
      else cargarScript().then(dibujar, () => undefined);
    },
    { once: true },
  );
  return {
    activo: true,
    token: () => token,
    reiniciar: () => {
      token = null;
      if (widget !== null) api()?.reset(widget);
    },
  };
}
