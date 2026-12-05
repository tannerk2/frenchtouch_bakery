import path from 'node:path'
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib'
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2'
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers'
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations'
import type * as acm from 'aws-cdk-lib/aws-certificatemanager'
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront'
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins'
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch'
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions'
import * as cognito from 'aws-cdk-lib/aws-cognito'
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb'
import * as iam from 'aws-cdk-lib/aws-iam'
import * as lambda from 'aws-cdk-lib/aws-lambda'
import * as logs from 'aws-cdk-lib/aws-logs'
import * as route53 from 'aws-cdk-lib/aws-route53'
import * as targets from 'aws-cdk-lib/aws-route53-targets'
import * as s3 from 'aws-cdk-lib/aws-s3'
import * as sns from 'aws-cdk-lib/aws-sns'
import type { Construct } from 'constructs'

type SiteStackProps = StackProps & {
  domain?: { name: string; zone: route53.IHostedZone; certificate: acm.ICertificate }
}

// Static site on S3 + CloudFront, plus a serverless admin: Cognito sign-in hands the browser temporary
// AWS credentials that can only write the site content file and photo uploads.
// Orders are saved through a small API (/api/* on the same domain) into DynamoDB before they are emailed,
// and Agathe sees them in the admin. Alarms email the site owner when something goes wrong.
export class SiteStack extends Stack {
  constructor(scope: Construct, id: string, props: SiteStackProps) {
    super(scope, id, props)
    const { domain } = props

    // The built website. scripts/deploy.sh syncs `out/` here with --delete on every deploy.
    const siteBucket = new s3.Bucket(this, 'SiteBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
    })

    // Agathe's content (data/site.json and uploads/). A separate bucket, so a site deploy can never touch it.
    // Versioning keeps every earlier save for 90 days in case something needs restoring.
    const contentBucket = new s3.Bucket(this, 'ContentBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      lifecycleRules: [{ noncurrentVersionExpiration: Duration.days(90), expiredObjectDeleteMarker: true }],
      // The admin page writes straight from the browser. Writes still need signed admin credentials.
      cors: [
        {
          allowedOrigins: ['http://localhost:3000', 'https://*.cloudfront.net', ...(domain ? [`https://${domain.name}`] : [])],
          allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.HEAD, s3.HttpMethods.PUT, s3.HttpMethods.DELETE],
          allowedHeaders: ['*'],
          exposedHeaders: ['ETag', 'x-amz-request-id', 'x-amz-id-2', 'x-amz-server-side-encryption', 'x-amz-version-id'],
          maxAge: 3000,
        },
      ],
      removalPolicy: RemovalPolicy.RETAIN,
    })

    const csp = [
      "default-src 'self'",
      // The static export inlines Next.js bootstrap scripts and styles, so nonces aren't an option.
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self'",
      [
        "connect-src 'self'",
        'https://api.web3forms.com',
        `https://cognito-idp.${this.region}.amazonaws.com`,
        `https://cognito-identity.${this.region}.amazonaws.com`,
        `https://${contentBucket.bucketRegionalDomainName}`,
      ].join(' '),
      "form-action 'self' https://api.web3forms.com",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "object-src 'none'",
    ].join('; ')

    const securityHeaders = new cloudfront.ResponseHeadersPolicy(this, 'SecurityHeaders', {
      securityHeadersBehavior: {
        contentSecurityPolicy: { contentSecurityPolicy: csp, override: true },
        strictTransportSecurity: { accessControlMaxAge: Duration.days(365), includeSubdomains: true, override: true },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN, override: true },
      },
    })

    const urlRewrite = new cloudfront.Function(this, 'UrlRewrite', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromFile({ filePath: path.join(__dirname, '../functions/url-rewrite.js') }),
    })

    const contentOrigin = origins.S3BucketOrigin.withOriginAccessControl(contentBucket)
    const contentBehavior = (cachePolicy: cloudfront.ICachePolicy): cloudfront.BehaviorOptions => ({
      origin: contentOrigin,
      cachePolicy,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      responseHeadersPolicy: securityHeaders,
      compress: true,
    })

    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: 'French Touch Bakery',
      defaultRootObject: 'index.html',
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: securityHeaders,
        functionAssociations: [{ function: urlRewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
        compress: true,
      },
      additionalBehaviors: {
        // Never cached, so a save shows up on the very next page load.
        '/data/*': contentBehavior(cloudfront.CachePolicy.CACHING_DISABLED),
        // Every upload gets a new random file name, so long caching is safe.
        '/uploads/*': contentBehavior(cloudfront.CachePolicy.CACHING_OPTIMIZED),
      },
      // S3 answers 403 for missing files because CloudFront isn't allowed to list the buckets.
      errorResponses: [403, 404].map((httpStatus) => ({
        httpStatus,
        responseHttpStatus: 404,
        responsePagePath: '/404.html',
        ttl: Duration.minutes(1),
      })),
      ...(domain ? { domainNames: [domain.name, `www.${domain.name}`], certificate: domain.certificate } : {}),
    })

    if (domain) {
      const target = route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(distribution))
      for (const [key, recordName] of [['Apex', domain.name], ['Www', `www.${domain.name}`]]) {
        new route53.ARecord(this, `${key}A`, { zone: domain.zone, recordName, target })
        new route53.AaaaRecord(this, `${key}Aaaa`, { zone: domain.zone, recordName, target })
      }
    }

    const siteUrl = domain ? `https://${domain.name}` : `https://${distribution.distributionDomainName}`

    const userPool = new cognito.UserPool(this, 'AdminUsers', {
      // Only people invited with scripts/invite-admin.sh can sign in.
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      autoVerify: { email: true },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      featurePlan: cognito.FeaturePlan.LITE,
      passwordPolicy: {
        minLength: 10,
        requireLowercase: false,
        requireUppercase: false,
        requireDigits: false,
        requireSymbols: false,
        tempPasswordValidity: Duration.days(7),
      },
      userInvitation: {
        emailSubject: 'Your French Touch Bakery website login',
        emailBody: [
          `Bonjour! You can now update the French Touch Bakery menu, events and gallery at ${siteUrl}/admin`,
          'Email: {username}<br>Temporary password: {####}',
          'You will choose your own password the first time you sign in. This temporary password expires in 7 days.',
        ].join('<br><br>'),
      },
      // Also used for the "Forgot your password?" code.
      userVerification: {
        emailSubject: 'Your French Touch Bakery verification code',
        emailBody: 'Your French Touch Bakery verification code is {####}',
      },
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    })

    const client = userPool.addClient('AdminWebClient', {
      authFlows: { userSrp: true },
      disableOAuth: true,
      preventUserExistenceErrors: true,
      refreshTokenValidity: Duration.days(30),
    })

    const identityPool = new cognito.CfnIdentityPool(this, 'AdminIdentityPool', {
      allowUnauthenticatedIdentities: false,
      cognitoIdentityProviders: [{ clientId: client.userPoolClientId, providerName: userPool.userPoolProviderName }],
    })

    const adminRole = new iam.Role(this, 'AdminRole', {
      description: 'Signed-in French Touch Bakery admins: write site content and photos',
      assumedBy: new iam.FederatedPrincipal(
        'cognito-identity.amazonaws.com',
        {
          StringEquals: { 'cognito-identity.amazonaws.com:aud': identityPool.ref },
          'ForAnyValue:StringLike': { 'cognito-identity.amazonaws.com:amr': 'authenticated' },
        },
        'sts:AssumeRoleWithWebIdentity',
      ),
    })
    adminRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:PutObject'],
        resources: [contentBucket.arnForObjects('data/site.json'), contentBucket.arnForObjects('uploads/*')],
      }),
    )
    adminRole.addToPolicy(
      new iam.PolicyStatement({ actions: ['s3:DeleteObject'], resources: [contentBucket.arnForObjects('uploads/*')] }),
    )

    new cognito.CfnIdentityPoolRoleAttachment(this, 'AdminIdentityPoolRoles', {
      identityPoolId: identityPool.ref,
      roles: { authenticated: adminRole.roleArn },
    })

    // ---- Orders ----

    // Every order request, saved before it is emailed. Customer details live here and nowhere public.
    // Items: pk "ORDER" + sk "<createdAt>#<order number>"; pk "DAILY" + sk "<date>" counts orders per day
    // (counters expire after a week through `expiresAt`).
    const ordersTable = new dynamodb.TableV2(this, 'Orders', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      timeToLiveAttribute: 'expiresAt',
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    })

    const ordersLogs = new logs.LogGroup(this, 'OrdersFunctionLogs', {
      retention: logs.RetentionDays.THREE_MONTHS,
      removalPolicy: RemovalPolicy.DESTROY,
    })

    const ordersFunction = new lambda.Function(this, 'OrdersFunction', {
      description: 'French Touch Bakery order API: saves orders and serves them to the admin',
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../functions/orders')),
      memorySize: 256,
      timeout: Duration.seconds(10),
      logGroup: ordersLogs,
      environment: { TABLE_NAME: ordersTable.tableName, DAILY_LIMIT: '60' },
    })
    ordersFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:Query'],
        resources: [ordersTable.tableArn],
      }),
    )

    // Throttled for the whole API: plenty for a home bakery, and a cap on how fast anything can hammer it.
    const ordersApi = new apigw.HttpApi(this, 'OrdersApi', { description: 'French Touch Bakery orders', createDefaultStage: false })
    new apigw.HttpStage(this, 'OrdersApiStage', {
      httpApi: ordersApi,
      stageName: '$default',
      autoDeploy: true,
      throttle: { rateLimit: 2, burstLimit: 10 },
    })
    const ordersIntegration = new HttpLambdaIntegration('OrdersIntegration', ordersFunction)
    // Admin routes need a signed-in admin's Cognito access token; API Gateway checks it before the function runs.
    const adminAuthorizer = new HttpJwtAuthorizer('AdminJwt', `https://cognito-idp.${this.region}.amazonaws.com/${userPool.userPoolId}`, {
      jwtAudience: [client.userPoolClientId],
    })
    for (const routePath of ['/api/orders', '/api/orders/email-status']) {
      ordersApi.addRoutes({ path: routePath, methods: [apigw.HttpMethod.POST], integration: ordersIntegration })
    }
    for (const routePath of ['/api/admin/orders', '/api/admin/orders/status']) {
      ordersApi.addRoutes({
        path: routePath,
        methods: [apigw.HttpMethod.POST],
        integration: ordersIntegration,
        authorizer: adminAuthorizer,
      })
    }

    // Served from the site's own domain, so the browser needs no CORS and the CSP's 'self' covers it.
    distribution.addBehavior(
      '/api/*',
      new origins.HttpOrigin(`${ordersApi.apiId}.execute-api.${this.region}.amazonaws.com`),
      {
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
        responseHeadersPolicy: securityHeaders,
      },
    )

    // Alarms email whoever is subscribed to this topic (scripts/subscribe-alerts.sh). The address is
    // added outside CDK so it never ends up in this public repo.
    const alerts = new sns.Topic(this, 'OrderAlerts', { displayName: 'French Touch Bakery alerts' })
    const alarmOn = (id: string, metric: cloudwatch.IMetric, description: string) => {
      const alarm = new cloudwatch.Alarm(this, id, {
        alarmDescription: description,
        metric,
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      })
      alarm.addAlarmAction(new cwActions.SnsAction(alerts))
    }
    const logEventMetric = (id: string, event: string) =>
      new logs.MetricFilter(this, id, {
        logGroup: ordersLogs,
        filterPattern: logs.FilterPattern.stringValue('$.event', '=', event),
        metricNamespace: 'FrenchTouchBakery',
        metricName: id,
        metricValue: '1',
      }).metric({ statistic: 'Sum', period: Duration.minutes(5) })

    alarmOn(
      'OrdersFunctionErrorsAlarm',
      ordersFunction.metricErrors({ statistic: 'Sum', period: Duration.minutes(5) }),
      'The order API failed. Orders may not be saving: check the OrdersFunction logs. The order email still goes out from the browser.',
    )
    alarmOn(
      'OrderEmailFailedAlarm',
      logEventMetric('OrderEmailFailed', 'email_failed'),
      'An order was saved but its Web3Forms email to Agathe did not send. It is in the admin Orders tab; let her know.',
    )
    alarmOn(
      'OrderDailyLimitAlarm',
      logEventMetric('OrderDailyLimit', 'daily_limit'),
      'The daily order limit was reached, so further orders today are being turned away. Likely spam: check the admin Orders tab.',
    )

    // scripts/deploy.sh reads these into lib/aws-config.json.
    new CfnOutput(this, 'Region', { value: this.region })
    new CfnOutput(this, 'SiteUrl', { value: siteUrl })
    new CfnOutput(this, 'SiteBucketName', { value: siteBucket.bucketName })
    new CfnOutput(this, 'ContentBucketName', { value: contentBucket.bucketName })
    new CfnOutput(this, 'DistributionId', { value: distribution.distributionId })
    new CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId })
    new CfnOutput(this, 'UserPoolClientId', { value: client.userPoolClientId })
    new CfnOutput(this, 'IdentityPoolId', { value: identityPool.ref })
    new CfnOutput(this, 'OrdersTableName', { value: ordersTable.tableName })
    new CfnOutput(this, 'AlertTopicArn', { value: alerts.topicArn })
  }
}
