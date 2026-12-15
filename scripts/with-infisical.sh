#!/bin/sh
# Runs a command with the secrets in Infisical's prod environment set as
# environment variables. The service unit runs lipservice through it when
# ~/.config/lipservice/infisical.env exists, and passes that file's
# settings in: the machine identity's client ID and secret, the project ID
# and Infisical's address.
#
# It fails if Infisical can't be reached, and systemd starts it again, so
# lipservice waits for Infisical after a power cut. The CLI keeps an encrypted
# offline copy of the secrets in ~/.infisical/secrets-backup, readable only by
# this user.
set -eu

# Logging in as the machine identity, never as a person, keeps
# `infisical run` from falling back to a personal login or a browser.
INFISICAL_TOKEN=$(infisical login --method=universal-auth --silent --plain)
export INFISICAL_TOKEN
unset INFISICAL_UNIVERSAL_AUTH_CLIENT_ID INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET

# The command gets the secrets but not the token.
exec infisical run --env=prod --silent -- env -u INFISICAL_TOKEN "$@"
