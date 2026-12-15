import { dataPolicySummary } from "../config.ts";
import type { RouteCatalogue } from "../model-catalogue.ts";

// What `GET /v1/admin/routes` shows (ADR 0079 section 2): the model routes an administrator may pick an agent's model
// from. Each row is built field by field from the published routes document, so nothing else a route holds can reach
// it: never a key, a key file, an address or a header. A disabled route is left out, since no agent can run on it.

/** One enabled route as a form shows it. */
interface RouteView {
  /** `<provider>/<model id>`, or `@<provider id>/<model id>` for an administrator's route: the value an agent's model names. */
  readonly id: string;
  /** The part of `id` before its first `/`, so `provider/model` is always `id`. */
  readonly provider: string;
  readonly model: string;
  /** Who owns the route: the operator's routes file, or an administrator (`routes.admin`). */
  readonly owner: "file" | "admin";
  /** An administrator's route: the kind of provider it sends to (`openai`, `groq`, ...). */
  readonly kind?: string;
  /** The class a destination other than OpenRouter's own address declares (ADR 0067); absent where OpenRouter's routing applies. */
  readonly dataPolicyClass?: "operator-local" | "provider-attested";
  /** The same fixed line the Agents page's Engine Setup shows (config.ts dataPolicySummary). */
  readonly dataPolicySummary?: string;
}

/** The enabled routes of `catalogue`, in the document's order. */
export function routesView(catalogue: RouteCatalogue): RouteView[] {
  return catalogue.routes.filter((route) => route.enabled).map((route) => {
    const policy = route.model.dataPolicy;
    return {
      id: route.id, ...(route.admin === undefined
        ? { provider: route.model.provider, model: route.model.id, owner: "file" as const }
        : { provider: `@${route.admin.providerId}`, model: route.model.id, owner: "admin" as const, kind: route.model.provider }),
      ...(policy?.class === undefined ? {} : { dataPolicyClass: policy.class }),
      ...(policy === undefined ? {} : { dataPolicySummary: dataPolicySummary(policy) }),
    };
  });
}
