-- Account names are free text. Claude picks an account by name, so two accounts of one app may not
-- differ only by capital letters.
CREATE UNIQUE INDEX accounts_provider_label_nocase ON accounts (provider, label COLLATE NOCASE);
