-- Profile pictures (#315): the uploaded picture's storage key. Null shows initials.
ALTER TABLE "users" ADD COLUMN "avatar_key" TEXT;
