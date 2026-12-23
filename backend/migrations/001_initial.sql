CREATE TABLE users (
    user_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email text UNIQUE,
    password_hash bytea,
    password_salt bytea,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (num_nonnulls(email, password_hash, password_salt) IN (0, 3))
);

CREATE TABLE profiles (
    user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
    revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
    city text NOT NULL CHECK (city IN ('Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune')),
    address text NOT NULL CHECK (char_length(address) BETWEEN 1 AND 160),
    lat double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
    lng double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
    diet text NOT NULL CHECK (diet IN ('any', 'veg', 'egg', 'nonveg', 'jain')),
    allergens text[] NOT NULL CHECK (allergens <@ ARRAY[
        'peanut', 'tree_nut', 'dairy', 'gluten', 'soy', 'shellfish', 'egg', 'fish', 'sesame'
    ]),
    budget_inr integer CHECK (budget_inr BETWEEN 1 AND 50000)
);

CREATE TABLE user_tokens (
    token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
    user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    scope text NOT NULL CHECK (scope IN ('browser', 'commerce', 'eval')),
    expires_at timestamptz NOT NULL
);

CREATE INDEX user_tokens_user_scope_idx ON user_tokens (user_id, scope);

CREATE TABLE restaurants (
    restaurant_id text PRIMARY KEY CHECK (restaurant_id ~ '^R[0-9]{3}$'),
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 96),
    city text NOT NULL CHECK (city IN ('Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune')),
    cuisine text NOT NULL CHECK (char_length(cuisine) BETWEEN 1 AND 48),
    lat double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
    lng double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
    rating double precision NOT NULL CHECK (rating BETWEEN 0 AND 5),
    open_hours text NOT NULL CHECK (char_length(open_hours) BETWEEN 1 AND 40),
    is_open boolean NOT NULL,
    price_band smallint NOT NULL CHECK (price_band BETWEEN 1 AND 4)
);

CREATE INDEX restaurants_city_idx ON restaurants (city);

CREATE TABLE dishes (
    dish_id text PRIMARY KEY CHECK (dish_id ~ '^D[0-9]{4}$'),
    restaurant_id text NOT NULL REFERENCES restaurants,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 96),
    veg_type text NOT NULL CHECK (veg_type IN ('veg', 'egg', 'nonveg')),
    jain_friendly boolean NOT NULL,
    allergens text[] NOT NULL CHECK (allergens <@ ARRAY[
        'peanut', 'tree_nut', 'dairy', 'gluten', 'soy', 'shellfish', 'egg', 'fish', 'sesame'
    ]),
    unit_price_inr integer NOT NULL CHECK (unit_price_inr BETWEEN 1 AND 50000),
    prep_minutes integer NOT NULL CHECK (prep_minutes BETWEEN 1 AND 240),
    spice_level smallint NOT NULL CHECK (spice_level BETWEEN 1 AND 5),
    rating double precision NOT NULL CHECK (rating BETWEEN 0 AND 5),
    UNIQUE (restaurant_id, dish_id)
);

CREATE TABLE carts (
    user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
    restaurant_id text REFERENCES restaurants,
    revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
    constraints jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(constraints) = 'object'),
    UNIQUE (user_id, restaurant_id)
);

CREATE TABLE cart_items (
    user_id uuid NOT NULL,
    restaurant_id text NOT NULL,
    dish_id text NOT NULL,
    quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 20),
    PRIMARY KEY (user_id, dish_id),
    FOREIGN KEY (user_id, restaurant_id) REFERENCES carts (user_id, restaurant_id) ON DELETE CASCADE,
    FOREIGN KEY (restaurant_id, dish_id) REFERENCES dishes (restaurant_id, dish_id)
);

CREATE TABLE confirmations (
    confirmation_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES carts ON DELETE CASCADE,
    cart_revision integer NOT NULL CHECK (cart_revision >= 0),
    profile_revision integer NOT NULL CHECK (profile_revision >= 0),
    total_inr integer NOT NULL CHECK (total_inr BETWEEN 1 AND 1000000),
    expires_at timestamptz NOT NULL,
    invalidated_at timestamptz,
    consumed_at timestamptz,
    UNIQUE (user_id, confirmation_id),
    CHECK (num_nonnulls(invalidated_at, consumed_at) <= 1)
);

CREATE UNIQUE INDEX confirmations_active_revision_idx ON confirmations (user_id, cart_revision)
    WHERE invalidated_at IS NULL AND consumed_at IS NULL;

CREATE TABLE orders (
    order_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL,
    confirmation_id uuid NOT NULL UNIQUE,
    restaurant_id text NOT NULL REFERENCES restaurants,
    total_inr integer NOT NULL CHECK (total_inr BETWEEN 1 AND 1000000),
    eta_minutes integer NOT NULL CHECK (eta_minutes BETWEEN 1 AND 300),
    placed_at timestamptz NOT NULL,
    cancelled_at timestamptz CHECK (cancelled_at >= placed_at),
    UNIQUE (user_id, order_id),
    FOREIGN KEY (user_id, confirmation_id) REFERENCES confirmations (user_id, confirmation_id)
);

CREATE TABLE order_items (
    user_id uuid NOT NULL,
    order_id uuid NOT NULL,
    dish_id text NOT NULL CHECK (dish_id ~ '^D[0-9]{4}$'),
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 96),
    quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 20),
    unit_price_inr integer NOT NULL CHECK (unit_price_inr BETWEEN 1 AND 50000),
    PRIMARY KEY (user_id, order_id, dish_id),
    FOREIGN KEY (user_id, order_id) REFERENCES orders (user_id, order_id) ON DELETE CASCADE
);

CREATE TABLE chats (
    chat_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    last_response jsonb,
    pending_confirmation_id uuid,
    pending_stage text CHECK (pending_stage IN ('first', 'high')),
    lease_id uuid,
    lease_expires_at timestamptz,
    UNIQUE (user_id, chat_id),
    FOREIGN KEY (user_id, pending_confirmation_id) REFERENCES confirmations (user_id, confirmation_id),
    CHECK (num_nonnulls(pending_confirmation_id, pending_stage) IN (0, 2)),
    CHECK (num_nonnulls(lease_id, lease_expires_at) IN (0, 2))
);

CREATE TABLE chat_turns (
    user_id uuid NOT NULL,
    turn_id uuid NOT NULL,
    chat_id uuid NOT NULL,
    request_hash bytea NOT NULL CHECK (octet_length(request_hash) = 32),
    response jsonb,
    PRIMARY KEY (user_id, turn_id),
    FOREIGN KEY (user_id, chat_id) REFERENCES chats (user_id, chat_id) ON DELETE CASCADE
);
