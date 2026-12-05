#!/usr/bin/env bash
# Sends order alerts (order API errors, order emails that failed, the daily order limit) to an email address.
# The address is stored only in AWS, never in this public repo. AWS first emails a confirmation link;
# alerts only arrive after it's clicked.
#   scripts/subscribe-alerts.sh you@example.com     subscribe an address
#   scripts/subscribe-alerts.sh --test              send a test alert to everyone subscribed
#   scripts/subscribe-alerts.sh --list              show who is subscribed
set -euo pipefail
cd "$(dirname "$0")/.."

TOPIC=$(node -p "require('./infra/cdk-outputs.json').FrenchTouchSite.AlertTopicArn")
REGION=$(node -p "require('./infra/cdk-outputs.json').FrenchTouchSite.Region")

case "${1:-}" in
  --test)
    aws sns publish --region "$REGION" --topic-arn "$TOPIC" --subject 'French Touch Bakery: test alert' \
      --message 'This is a test. Real alerts arrive here if orders stop saving or an order email fails to send.' \
      --query MessageId --output text >/dev/null
    echo "Test alert sent."
    ;;
  --list)
    aws sns list-subscriptions-by-topic --region "$REGION" --topic-arn "$TOPIC" \
      --query 'Subscriptions[].[Endpoint,SubscriptionArn]' --output table
    ;;
  *)
    EMAIL=${1:-}
    if [ -z "$EMAIL" ]; then read -rp "Email address for alerts: " EMAIL; fi
    aws sns subscribe --region "$REGION" --topic-arn "$TOPIC" --protocol email --notification-endpoint "$EMAIL" \
      --query SubscriptionArn --output text >/dev/null
    echo "Check $EMAIL for \"AWS Notification - Subscription Confirmation\" and click the link (it may be in junk)."
    ;;
esac
