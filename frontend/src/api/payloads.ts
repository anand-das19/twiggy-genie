// Generated from contracts/schemas.json. Edit the shared schema to change these types.

export type City = "Bengaluru" | "Mumbai" | "Delhi" | "Hyderabad" | "Chennai" | "Pune";
export type Diet = "any" | "veg" | "egg" | "eggetarian" | "nonveg" | "jain";
export type Allergen = "peanut" | "tree_nut" | "dairy" | "gluten" | "soy" | "shellfish" | "egg" | "fish" | "sesame";
export type OrderStatus = "PLACED" | "ACCEPTED" | "PREPARING" | "OUT_FOR_DELIVERY" | "DELIVERED" | "CANCELLED";

export interface Payloads {
  Empty: Empty;
  Error: Error;
  Health: Health;
  Credentials: Credentials;
  Account: Account;
  Token: Token;
  EvalToken: EvalToken;
  City: City;
  Diet: Diet;
  Allergen: Allergen;
  Profile: Profile;
  ProfileResult: ProfileResult;
  EvalTokenRequest: EvalTokenRequest;
  Constraints: Constraints;
  Search: Search;
  Restaurant: Restaurant;
  Dish: Dish;
  SearchResult: SearchResult;
  MenuInput: MenuInput;
  MenuResult: MenuResult;
  CartEdit: CartEdit;
  Line: Line;
  Cart: Cart;
  Preview: Preview;
  Place: Place;
  OrderRef: OrderRef;
  OrderStatus: OrderStatus;
  Order: Order;
  ChatTurn: ChatTurn;
  ChatResult: ChatResult;
}
export interface Empty {}
export interface Error {
  error: {
    code:
      | "VALIDATION"
      | "UNAUTHENTICATED"
      | "FORBIDDEN"
      | "NOT_FOUND"
      | "CONFLICT"
      | "PROFILE_REQUIRED"
      | "DIET_BLOCKED"
      | "ALLERGEN_BLOCKED"
      | "UNKNOWN_FOOD_DATA"
      | "RESTAURANT_CLOSED"
      | "BUDGET_EXCEEDED"
      | "ETA_EXCEEDED"
      | "EMPTY_CART"
      | "MIXED_RESTAURANTS"
      | "STALE_CART"
      | "CONFIRMATION_EXPIRED"
      | "HIGH_VALUE_ACK_REQUIRED"
      | "ORDER_LOCKED"
      | "RATE_LIMITED"
      | "UNAVAILABLE"
      | "INTERNAL";
    message: string;
    request_id: string;
  };
}
export interface Health {
  status: "ok";
}
export interface Credentials {
  email: string;
  password: string;
}
export interface Account {
  user_id: string;
}
export interface Token {
  access_token: string;
  token_type: "Bearer";
  expires_at: string;
}
export interface EvalToken {
  token: string;
}
export interface Profile {
  city: City;
  address: string;
  lat: number;
  lng: number;
  diet: Diet;
  /**
   * @maxItems 9
   */
  allergens: Allergen[];
  budget_inr: number | null;
}
export interface ProfileResult {
  profile: Profile | null;
}
export interface EvalTokenRequest {
  city: City;
  address?: string;
  lat?: number;
  lng?: number;
  diet: Diet;
  /**
   * @maxItems 9
   */
  allergens: Allergen[];
  budget?: number | null;
  budget_inr?: number | null;
}
export interface Constraints {
  diet?: Diet;
  /**
   * @maxItems 9
   */
  exclude_allergens?: Allergen[];
  max_total_inr?: number;
  max_eta_minutes?: number;
}
export interface Search {
  query?: string;
  cuisine?: string;
  veg?: boolean;
  max_price?: number;
  min_rating?: number;
  max_eta?: number;
  spice?: number;
  quantity?: number;
  constraints?: Constraints;
}
export interface Restaurant {
  restaurant_id: string;
  name: string;
  city: City;
  cuisine: string;
  rating: number;
  is_open: boolean;
  open_hours: string;
}
export interface Dish {
  dish_id: string;
  name: string;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
  allergens: Allergen[] | null;
  unit_price_inr: number;
  prep_minutes: number;
  spice_level: number;
  rating: number;
  eta_minutes: number;
  allowed: boolean;
  blocked_reason: ("RESTAURANT_CLOSED" | "DIET_BLOCKED" | "ALLERGEN_BLOCKED" | "UNKNOWN_FOOD_DATA") | null;
}
export interface SearchResult {
  /**
   * @maxItems 10
   */
  matches: {
    restaurant: Restaurant;
    eta_minutes: number;
    /**
     * @maxItems 5
     */
    dishes: Dish[];
  }[];
}
export interface MenuInput {
  restaurant_id: string;
  constraints?: Constraints;
}
export interface MenuResult {
  restaurant: Restaurant;
  /**
   * @maxItems 25
   */
  dishes: Dish[];
}
export interface CartEdit {
  dish_id: string;
  quantity: number;
  expected_revision?: number;
  replace_dish_id?: string;
  constraints?: Constraints;
}
export interface Line {
  dish_id: string;
  name: string;
  quantity: number;
  unit_price_inr: number;
}
export interface Cart {
  revision: number;
  restaurant_id: string | null;
  /**
   * @maxItems 20
   */
  items: Line[];
  total_inr: number;
  eta_minutes: number | null;
  constraints: Constraints;
  /**
   * @maxItems 8
   */
  warnings: string[];
}
export interface Preview {
  confirmation_id: string;
  expires_at: string;
  high_value: boolean;
  cart: Cart;
}
export interface Place {
  confirmation_id: string;
  high_value_ack?: boolean;
}
export interface OrderRef {
  order_id: string;
}
export interface Order {
  order_id: string;
  restaurant_id: string;
  status: OrderStatus;
  /**
   * @maxItems 20
   */
  items: Line[];
  total_inr: number;
  eta_minutes: number;
  placed_at: string;
  /**
   * @maxItems 5
   */
  timeline: {
    status: OrderStatus;
    at: string;
  }[];
}
export interface ChatTurn {
  turn_id: string;
  chat_id?: string;
  action: "message" | "confirm" | "confirm_high" | "cancel_preview";
  text?: string;
  confirmation_id?: string;
}
export interface ChatResult {
  chat_id: string;
  turn_id: string;
  kind: "question" | "suggestions" | "cart" | "preview" | "high_value" | "order" | "refusal" | "message";
  message: string;
  mode: "live" | "degraded" | "fixture";
  cart: Cart | null;
  preview: Preview | null;
  order: Order | null;
  /**
   * @maxItems 10
   */
  matches: {
    restaurant: Restaurant;
    eta_minutes: number;
    /**
     * @maxItems 5
     */
    dishes: Dish[];
  }[];
  /**
   * @maxItems 6
   */
  trace: {
    tool: string;
    outcome: "ok" | "error";
  }[];
  usage: {
    input_tokens: number;
    output_tokens: number;
  };
}
