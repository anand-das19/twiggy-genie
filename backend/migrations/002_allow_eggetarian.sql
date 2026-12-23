ALTER TABLE profiles
    DROP CONSTRAINT profiles_diet_check,
    ADD CONSTRAINT profiles_diet_check
    CHECK (diet IN ('any', 'veg', 'egg', 'eggetarian', 'nonveg', 'jain'));
