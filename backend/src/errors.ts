const errors = {
  VALIDATION: { status: 400, message: "The request is invalid." },
  UNAUTHENTICATED: { status: 401, message: "Authentication required." },
  FORBIDDEN: { status: 403, message: "Access denied." },
  NOT_FOUND: { status: 404, message: "Resource not found." },
  CONFLICT: { status: 409, message: "The request conflicts with the current state." },
  PROFILE_REQUIRED: { status: 422, message: "Save a profile first." },
  DIET_BLOCKED: { status: 422, message: "The dish does not meet the diet restrictions." },
  ALLERGEN_BLOCKED: { status: 422, message: "The dish has an excluded allergen." },
  UNKNOWN_FOOD_DATA: { status: 422, message: "The dish has incomplete food information." },
  RESTAURANT_CLOSED: { status: 409, message: "The restaurant is closed." },
  BUDGET_EXCEEDED: { status: 422, message: "The cart total exceeds the budget limit." },
  ETA_EXCEEDED: { status: 422, message: "The delivery estimate exceeds the allowed limit." },
  EMPTY_CART: { status: 409, message: "The cart is empty." },
  MIXED_RESTAURANTS: { status: 409, message: "Items must come from one restaurant." },
  STALE_CART: { status: 409, message: "The cart or confirmation has changed." },
  CONFIRMATION_EXPIRED: { status: 409, message: "The confirmation has expired." },
  HIGH_VALUE_ACK_REQUIRED: { status: 409, message: "Acknowledge the high order total." },
  ORDER_LOCKED: { status: 409, message: "The order can no longer be cancelled." },
  RATE_LIMITED: { status: 429, message: "Too many requests. Try again later." },
  UNAVAILABLE: { status: 503, message: "The service is unavailable." },
  INTERNAL: { status: 500, message: "An internal error occurred." },
} as const;

export class ApiError extends Error {
  readonly status: number;

  constructor(readonly code: keyof typeof errors, message: string = errors[code].message) {
    super(message);
    this.status = errors[code].status;
  }
}

export function isApiErrorCode(code: unknown): code is keyof typeof errors {
  return typeof code === "string" && Object.hasOwn(errors, code);
}
